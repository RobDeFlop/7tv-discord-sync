import {
  ManagedEmote,
  ServerQuotas,
  type Change,
  type ManagedTier,
  type Quota,
  type DiscordEmoji,
  type EmojiImage,
  type SevenTvEmoteId,
  type ServerId,
  type ServerState,
  type SlotOccupant,
} from "../domain/index.ts";
import type { DiscordPort } from "../ports/index.ts";

import type { SyncReport } from "./sync-report.ts";

/** What a Managed Emote stands for: the 7TV emote, why it holds a Slot, and which quota it uses. */
export interface ManagedLink {
  sevenTvEmoteId: SevenTvEmoteId;
  tier: ManagedTier;
  quota: Quota;
}

/**
 * One Server's stored state together with its live Discord emojis, kept
 * consistent while a command or reconcile edits both.
 */
export class SyncedServer {
  private emojis: DiscordEmoji[];
  private quotaLookup: Promise<ServerQuotas> | undefined;

  public constructor(
    public readonly id: ServerId,
    public readonly state: ServerState,
    emojis: ReadonlyArray<DiscordEmoji>,
    private readonly discord: DiscordPort,
  ) {
    this.emojis = [...emojis];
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

  /** Names of every emoji except the one with `emojiId`. */
  public emojiNamesExcept(emojiId: string): string[] {
    return this.emojis.filter((e) => e.id !== emojiId).map((e) => e.name);
  }

  public emojisIn(quota: Quota): DiscordEmoji[] {
    return this.emojis.filter((e) => ServerQuotas.quotaOf(e.animated) === quota);
  }

  public usedIn(quota: Quota): number {
    return this.emojisIn(quota).length;
  }

  public downloadEmojiImage(emoji: DiscordEmoji): Promise<EmojiImage | null> {
    return this.discord.downloadEmojiImage(this.id, emoji);
  }

  /**
   * Upload an emoji and record it as a Managed Emote in one step: the Discord write,
   * the ServerState entry, the cleared problem and the `created` change always go together.
   */
  public async place(name: string, image: EmojiImage, link: ManagedLink, report: SyncReport): Promise<DiscordEmoji> {
    const created = await this.upload(name, image);
    this.adopt(created, name, link, report);
    return created;
  }

  /**
   * Upload an emoji the state does not know yet. The caller must follow with `adopt` or
   * `discardStaged`; it exists so a replacement can be verified before the original goes.
   */
  public stage(name: string, image: EmojiImage): Promise<DiscordEmoji> {
    return this.upload(name, image);
  }

  /** Record a staged emoji as a Managed Emote. `name` is the name reported to the admin. */
  public adopt(staged: DiscordEmoji, name: string, link: ManagedLink, report: SyncReport): void {
    this.state.problemLedger.placed(link.sevenTvEmoteId);
    this.state.addManagedEmote(new ManagedEmote(staged.id, link.sevenTvEmoteId, link.tier, link.quota));
    report.change({ type: "created", name, animated: staged.animated, sevenTvEmoteId: link.sevenTvEmoteId, tier: link.tier });
  }

  /** Delete a staged emoji that was never adopted. */
  public discardStaged(staged: DiscordEmoji): Promise<void> {
    return this.erase(staged);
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
    this.state.removeManagedEmote(managed);
    report.change({ type: "deleted", name: emoji.name, reason });
    return emoji;
  }

  private async upload(name: string, image: EmojiImage): Promise<DiscordEmoji> {
    const created = await this.discord.createEmoji(this.id, { name, image });
    this.emojis = [...this.emojis, created];
    return created;
  }

  private async erase(emoji: DiscordEmoji): Promise<void> {
    await this.discord.deleteEmoji(this.id, emoji.id);
    this.emojis = this.emojis.filter((e) => e.id !== emoji.id);
  }
}
