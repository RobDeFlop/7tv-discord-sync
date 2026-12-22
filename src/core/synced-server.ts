import {
  uniqueEmoteName,
  EmojiRejectedError,
  ManagedEmote,
  ServerQuotas,
  type Change,
  type Quota,
  QuotaUsage,
  type DiscordEmoji,
  type EmojiImage,
  type ServerId,
  type ServerState,
  type SlotOccupant,
} from "../domain/index.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import type { DiscordPort, EmojiUpload, StorePort } from "../ports/index.ts";

import type { SyncReport } from "./sync-report.ts";

/** What a Managed Emote stands for: the 7TV emote, why it holds a Slot, and which quota it uses. */
type ManagedIdentity = Pick<ManagedEmote, "sevenTvEmoteId" | "tier" | "quota">;

export interface ManagedReplacement {
  readonly name: string;
  readonly image: EmojiImage;
  readonly identity: ManagedIdentity;
}

/**
 * How `replaceManaged` ended. A replacement that fails before the original is gone keeps the
 * original; it never leaves the Server without the emote.
 */
export type ReplaceOutcome =
  | {
      kind: "replaced";
      /** The replacement as it exists on Discord. Its name differs from the wanted one if `renameFailure` is set. */
      emoji: DiscordEmoji;
      renameFailure?: unknown;
    }
  | { kind: "kept-original"; cause: unknown }
  | {
      kind: "kept-original-with-orphan";
      cause: unknown;
      /** The staged upload that could not be deleted. It stays a Managed Emote, so the next sync deletes it. */
      orphan: DiscordEmoji;
      cleanupCause: unknown;
    };

/**
 * One Server's stored state together with its live Discord emojis, kept
 * consistent while a command or reconcile edits both.
 */
export class SyncedServer {
  private emojis: DiscordEmoji[];
  private readonly discord: DiscordPort;
  private readonly store: StorePort;
  private quotaLookup: Promise<ServerQuotas> | undefined;

  public constructor(
    public readonly id: ServerId,
    public readonly state: ServerState,
    emojis: ReadonlyArray<DiscordEmoji>,
    ports: { readonly discord: DiscordPort; readonly store: StorePort },
  ) {
    this.emojis = [...emojis];
    this.discord = ports.discord;
    this.store = ports.store;
  }

  /** Every upload and deletion saves before the next Discord write, so an interrupted run keeps ownership. */
  public save(): Promise<void> {
    return this.store.save(this.id, this.state);
  }

  public findEmojiByName(name: string): DiscordEmoji | undefined {
    return this.emojis.find((e) => e.name === name);
  }

  /**
   * The Discord emoji a slot occupant stands for. Loading drops Managed Emotes
   * whose emoji is gone, so a missing one is a broken invariant, reported as such.
   */
  public emojiOf(occupant: SlotOccupant): DiscordEmoji {
    const emoji = this.emojis.find((e) => e.id === occupant.discordEmojiId);
    if (!emoji) throw new Error(`No Discord emoji ${occupant.discordEmojiId} on server ${this.id}`);
    return emoji;
  }

  /** Slot limits at the Server's boost level, looked up once per load. */
  public quotas(): Promise<ServerQuotas> {
    this.quotaLookup ??= this.discord.getQuotas(this.id);
    return this.quotaLookup;
  }

  public emojiNames(): string[] {
    return this.emojis.map((e) => e.name);
  }

  public emojiNamesExcept(emojiId: string): string[] {
    return this.emojis.filter((e) => e.id !== emojiId).map((e) => e.name);
  }

  public emojisIn(quota: Quota): DiscordEmoji[] {
    return this.emojis.filter((e) => ServerQuotas.quotaOf(e.animated) === quota);
  }

  public async usage(quota: Quota): Promise<QuotaUsage> {
    return new QuotaUsage(this.emojisIn(quota).length, (await this.quotas()).limit());
  }

  public downloadEmojiImage(emoji: DiscordEmoji): Promise<EmojiImage | null> {
    return this.discord.downloadEmojiImage(this.id, emoji);
  }

  /**
   * Upload an emoji and record it as a Managed Emote in one step: the Discord write,
   * the ServerState entry, the cleared problem and the `created` change always go together, then are saved.
   */
  public async place(
    emoji: EmojiUpload,
    identity: ManagedIdentity,
    report: SyncReport,
  ): Promise<DiscordEmoji> {
    const created = await this.upload(emoji);
    this.own(created, identity);
    this.announce(created, identity, report);
    await this.save();
    return created;
  }

  /**
   * Swap a Managed Emote's image: upload the replacement under `stagingName` first so a failed upload leaves the
   * original intact, then delete the original and rename the replacement to `replacement.name`.
   * An upload or save failure throws; every later Discord failure is returned, and the report names the emoji as it exists on Discord.
   */
  public async replaceManaged(
    original: ManagedEmote,
    replacement: ManagedReplacement,
    report: SyncReport,
  ): Promise<ReplaceOutcome> {
    const { name, image, identity } = replacement;
    const stagingName = uniqueEmoteName("crop_preview", this.emojiNames()).name;
    let staged: DiscordEmoji;
    try {
      staged = await this.upload({ name: stagingName, image });
    } catch (cause) {
      if (cause instanceof EmojiRejectedError) throw new EmojiRejectedError(name, { cause });
      throw cause;
    }
    const stagedEmote = this.own(staged, identity);
    await this.save();
    const originalEmoji = this.emojiOf(original);
    try {
      await this.erase(originalEmoji);
    } catch (cause) {
      try {
        await this.erase(staged);
      } catch (cleanupCause) {
        logger.write(
          LogLevel.Warn,
          `replacement_orphaned server=${Logger.field(this.id)} emoji=${Logger.field(staged.id)}`,
        );
        return { kind: "kept-original-with-orphan", cause, orphan: staged, cleanupCause };
      }
      this.state.removeManagedEmote(stagedEmote);
      await this.save();
      return { kind: "kept-original", cause };
    }
    // Outside the try: a failed save after the deletion must not delete the replacement too.
    await this.release(original, originalEmoji, report, "replaced");
    let emoji = staged;
    let renameFailure: unknown;
    try {
      await this.renameEmoji(staged, name);
      emoji = { ...staged, name };
    } catch (failure) {
      renameFailure = failure;
    }
    this.announce(emoji, identity, report);
    return { kind: "replaced", emoji, renameFailure };
  }

  /**
   * Make a Managed Emote a Requested Emote and say so. Clears its problem either way; an
   * emote that already was one only gets the "already here" notice.
   */
  public promote(
    managed: ManagedEmote,
    requestedName: string | undefined,
    report: SyncReport,
  ): void {
    const { name } = this.emojiOf(managed);
    this.state.problemLedger.placed(managed.sevenTvEmoteId);
    if (managed.tier === "requested") {
      report.say("info", `${name} is already on this Server.`);
      return;
    }
    this.state.promoteToRequested(managed, requestedName);
    report.say("info", `${name} is now a Requested Emote.`);
  }

  public async renameEmoji(emoji: DiscordEmoji, name: string): Promise<void> {
    await this.discord.renameEmoji(this.id, emoji.id, name);
    this.emojis = this.emojis.map((e) => (e.id === emoji.id ? { ...e, name } : e));
  }

  public async removeManaged(
    managed: ManagedEmote,
    report: SyncReport,
    reason: Extract<Change, { type: "deleted" }>["reason"],
  ): Promise<DiscordEmoji> {
    const emoji = this.emojiOf(managed);
    await this.erase(emoji);
    await this.release(managed, emoji, report, reason);
    return emoji;
  }

  private async release(
    managed: ManagedEmote,
    emoji: DiscordEmoji,
    report: SyncReport,
    reason: Extract<Change, { type: "deleted" }>["reason"],
  ): Promise<void> {
    this.state.removeManagedEmote(managed);
    report.change({ type: "deleted", name: emoji.name, reason });
    await this.save();
  }

  private own(emoji: DiscordEmoji, identity: ManagedIdentity): ManagedEmote {
    const managed = new ManagedEmote(
      emoji.id,
      identity.sevenTvEmoteId,
      identity.tier,
      identity.quota,
    );
    this.state.addManagedEmote(managed);
    return managed;
  }

  /** Report a placed Managed Emote under the name it has on Discord. */
  private announce(emoji: DiscordEmoji, identity: ManagedIdentity, report: SyncReport): void {
    this.state.problemLedger.placed(identity.sevenTvEmoteId);
    report.change({
      type: "created",
      name: emoji.name,
      animated: emoji.animated,
      sevenTvEmoteId: identity.sevenTvEmoteId,
      tier: identity.tier,
    });
  }

  private async upload(emoji: EmojiUpload): Promise<DiscordEmoji> {
    const created = await this.discord.createEmoji(this.id, emoji);
    this.emojis = [...this.emojis, created];
    return created;
  }

  private async erase(emoji: DiscordEmoji): Promise<void> {
    await this.discord.deleteEmoji(this.id, emoji.id);
    this.emojis = this.emojis.filter((e) => e.id !== emoji.id);
  }
}
