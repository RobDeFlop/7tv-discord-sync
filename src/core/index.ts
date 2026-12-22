import type {
  SevenTvEmote,
  SevenTvSetId,
  SevenTvUserId,
  ServerId,
  ServerStatus,
  SquareCropFraming,
  SyncResult,
  Tier,
  TierUsage,
  Quota,
} from "../domain/index.ts";
import {
  RateLimitError,
  type DiscordPort,
  type SevenTvChange,
  type SevenTvPort,
  type StorePort,
} from "../ports/index.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { AddEmoteCommand } from "./commands/add-emote-command.ts";
import { RemoveEmoteCommand } from "./commands/remove-emote-command.ts";
import { LinkSourceSetCommand } from "./commands/link-source-set-command.ts";
import type { Command } from "./commands/command.ts";
import {
  RequestedEmoteProposals,
  type ConfirmableEmoteProposal,
  type RequestedEmoteProposal,
} from "./requested-emote-proposal.ts";
import { QuotaShrink } from "./quota-shrink.ts";
import { Reconciler } from "./reconciler.ts";
import { ServerLock } from "./server-lock.ts";
import { ServerSession } from "./server-session.ts";
import { SlotAcquisition } from "./slot-acquisition.ts";
import { SourceSetMirror } from "./source-set-mirror.ts";
import { TrendingFill } from "./trending-fill.ts";
import { SyncReport } from "./sync-report.ts";
import { SyncScheduler, type SyncFailure, type SyncObserver } from "./sync-scheduler.ts";
import type { SyncedServer } from "./synced-server.ts";

export * from "./commands/index.ts";
export type { SyncObserver, SyncUpdate } from "./sync-scheduler.ts";
export type {
  ConfirmableEmoteProposal,
  RequestedEmoteProposal,
  UploadProposal,
} from "./requested-emote-proposal.ts";

export class SyncCore {
  private readonly lock = new ServerLock();
  private readonly session: ServerSession;
  private readonly allocator: SlotAcquisition;
  private readonly sourceSetMirror: SourceSetMirror;
  private readonly proposals: RequestedEmoteProposals;
  private readonly scheduler: SyncScheduler;
  private readonly commandTasks = new Set<Promise<unknown>>();
  private readonly removals = new Map<ServerId, Promise<void>>();
  private stopping = false;

  public constructor(
    private readonly sevenTv: SevenTvPort,
    private readonly discord: DiscordPort,
    private readonly store: StorePort,
    onSyncFailure: SyncFailure = () => {
      // Reporting is optional for callers; production passes a logger in src/bot/application.ts.
    },
  ) {
    this.session = new ServerSession(discord, store);
    this.allocator = new SlotAcquisition(sevenTv);
    this.proposals = new RequestedEmoteProposals(sevenTv, this.allocator);
    this.sourceSetMirror = new SourceSetMirror(sevenTv, this.allocator);
    const reconciler = new Reconciler(
      new QuotaShrink(),
      this.sourceSetMirror,
      new TrendingFill(sevenTv, this.allocator),
    );
    this.scheduler = new SyncScheduler(
      this.lock,
      (server, report) =>
        this.session.run(server, report, (synced) => reconciler.reconcile(synced, report)),
      onSyncFailure,
    );
  }

  /** Prepare an emote preview without saving state or changing any Discord emojis. */
  public async prepareEmoteAdd(server: ServerId, link: string): Promise<RequestedEmoteProposal> {
    return this.proposals.prepare(
      await this.session.load(server),
      await this.sevenTv.resolveEmoteLink(link),
      "full-frame",
    );
  }

  public async prepareEmoteSearch(server: ServerId, name: string): Promise<RequestedEmoteProposal> {
    let emote: SevenTvEmote | null;
    try {
      emote = await this.sevenTv.findEmoteByExactName(name);
    } catch (error) {
      logger.write(
        LogLevel.Warn,
        `emote_search_unavailable operation=prepare_preview server=${Logger.field(server)} ${Logger.failure(error)}`,
      );
      return {
        kind: "refused",
        feedback: { level: "error", text: "Could not search 7TV. Try again in a moment." },
      };
    }
    if (!emote)
      return {
        kind: "refused",
        feedback: { level: "info", text: "No exact emote name matched your search on 7TV." },
      };
    return this.proposals.prepare(await this.session.load(server), emote, "full-frame");
  }

  /** Prepare a square crop from the source artwork, without writing or reserving a Slot. */
  public async prepareEmoteCrop(
    server: ServerId,
    emote: SevenTvEmote,
    framing: SquareCropFraming = "square-crop",
  ): Promise<RequestedEmoteProposal> {
    return this.proposals.prepare(await this.session.load(server), emote, framing);
  }

  public linkSourceSet(
    server: ServerId,
    link: string,
    observer?: SyncObserver,
  ): Promise<SyncResult> {
    return this.apply(server, new LinkSourceSetCommand(link, this.sevenTv), observer);
  }

  /** Confirm the exact preview, or return typed feedback whose `reason` tells the caller how an admin can retry. */
  public addEmote(
    server: ServerId,
    proposal: ConfirmableEmoteProposal,
    name?: string,
  ): Promise<SyncResult> {
    return this.apply(server, new AddEmoteCommand(proposal, name, this.proposals));
  }

  public removeEmote(server: ServerId, name: string): Promise<SyncResult> {
    return this.apply(server, new RemoveEmoteCommand(name, this.sevenTv));
  }

  /**
   * Persist a Command and return its feedback. A setting requests a reconcile after saving.
   * With an observer, return after applying the setting and report sync pauses/results to that observer;
   * otherwise await the reconcile too. Unexpected Command errors reject; unexpected reconcile
   * failures are published as feedback to observers and thrown for callers without one.
   */
  public async apply(
    server: ServerId,
    command: Command,
    observer?: SyncObserver,
  ): Promise<SyncResult> {
    if (this.stopping || this.removals.has(server)) {
      const result = SyncCore.cancelledCommand();
      if (observer) await observer(server, { kind: "cancelled", result });
      return result;
    }
    const committed = this.lock
      .run(server, async () => {
        if (this.removals.has(server))
          return { result: SyncCore.cancelledCommand(), cancelled: true };
        const report = new SyncReport();
        let applied = false;
        try {
          await this.session.run(server, report, async (synced) => {
            await command.execute(synced, report);
            applied = true;
          });
        } catch (error) {
          if (!(error instanceof RateLimitError)) throw error;
          if (this.removals.has(server))
            return { result: SyncCore.cancelledCommand(), cancelled: true };
          const pause = this.scheduler.recover(server, error, report.toResult());
          report.say(
            "warning",
            `Discord stopped this command before it finished. ${pause} ${command.interruptedAdvice}`,
          );
        }
        if (this.removals.has(server))
          return { result: SyncCore.cancelledCommand(), cancelled: true };
        const result = report.toResult();
        const completion =
          applied && command.requestsSync
            ? this.scheduler.request(
                server,
                observer && ((target, update) => observer(target, update, result.feedback)),
              )
            : undefined;
        return { result, completion };
      })
      .then(async (outcome) => {
        if (!outcome.completion && observer) {
          const notified: Promise<void> = observer(server, {
            kind: outcome.cancelled ? "cancelled" : "finished",
            result: outcome.result,
          });
          await notified;
        }
        return { result: outcome.result, completion: outcome.completion };
      });
    this.commandTasks.add(committed);
    const remove = () => this.commandTasks.delete(committed);
    void committed.then(remove, remove);
    const { result, completion } = await committed;
    if (!completion || observer) return result;

    const done = await completion;
    if (done.error) throw done.error.cause;
    return {
      changes: done.result.changes,
      feedback: [...result.feedback, ...done.result.feedback],
    };
  }

  /**
   * Queue a reconcile and resolve when it finishes or is cancelled. An observer receives intermediate
   * retry notices and terminal feedback; unexpected failures reject only without an observer.
   */
  public async reconcile(
    server: ServerId,
    observer?: SyncObserver,
    trigger: "requested" | "automatic" = "requested",
  ): Promise<SyncResult> {
    const { result, error } = await this.scheduler.request(server, observer, trigger);
    if (error && !observer) throw error.cause;
    return result;
  }

  public storedServers(): Promise<ServerId[]> {
    return this.store.listServers();
  }

  public serversWithTrendingFill(): Promise<ServerId[]> {
    return this.store.listTrendingServers();
  }

  /** The Servers whose linked user switched sets, or has or may have a changed set active. */
  public async serversFollowing(changes: readonly SevenTvChange[]): Promise<ServerId[]> {
    const users = new Set<SevenTvUserId>();
    const sets = new Set<SevenTvSetId>();
    for (const change of changes) {
      if (change.type === "set-changed") sets.add(change.setId);
      else {
        users.add(change.userId);
        this.sourceSetMirror.forgetActiveSet(change.userId);
      }
    }
    const targets: ServerId[] = [];
    for (const server of await this.storedServers()) {
      const linked = (await this.store.load(server)).linkedUserId;
      if (linked === null) continue;
      if (users.has(linked) || (sets.size > 0 && this.sourceSetMirror.mayMirror(linked, sets)))
        targets.push(server);
    }
    return targets;
  }

  public async logChannelId(server: ServerId): Promise<string | null> {
    return (await this.store.load(server)).logChannelId;
  }

  public removeServer(server: ServerId): Promise<void> {
    const running = this.removals.get(server);
    if (running !== undefined) return running;
    this.scheduler.cancel(server);
    const removal = this.lock
      .run(server, () => this.store.remove(server))
      .finally(() => this.removals.delete(server));
    this.removals.set(server, removal);
    return removal;
  }

  private static cancelledCommand(): SyncResult {
    return SyncReport.single(
      "warning",
      "Command cancelled because the bot left this Server or is stopping.",
    );
  }

  public async syncIdle(): Promise<void> {
    while (this.commandTasks.size) await Promise.allSettled([...this.commandTasks]);
    await this.scheduler.idle();
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    await this.scheduler.stop();
    await this.syncIdle();
  }

  public async status(server: ServerId): Promise<ServerStatus> {
    const synced = await this.session.load(server);
    const { state } = synced;
    const last = this.scheduler.lastUpdate(server);
    return {
      ...(last ? { lastSync: last } : {}),
      manageExpressions: await this.discord.hasManageExpressions(server),
      writeQueue: this.discord.queueProgress(server),
      quotas: {
        static: await this.tierUsage(synced, "static"),
        animated: await this.tierUsage(synced, "animated"),
      },
      problems: [...state.problems],
      logChannelId: state.logChannelId,
      linkedUserId: state.linkedUserId,
      trending: { ...state.trending },
    };
  }

  private async tierUsage(synced: SyncedServer, quota: Quota): Promise<TierUsage> {
    const usage = await synced.usage(quota);
    const tierOf = new Map<string, Tier>(
      synced.state.managedEmotes.map((m) => [m.discordEmojiId, m.tier]),
    );
    const byTier: Record<Tier, number> = { reserved: 0, requested: 0, source: 0, trending: 0 };
    const inQuota = synced.emojisIn(quota);
    for (const e of inQuota) byTier[tierOf.get(e.id) ?? "reserved"]++;
    return {
      used: usage.used,
      free: usage.free(),
      byTier,
    };
  }
}
