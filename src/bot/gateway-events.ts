import type { SyncCore, SyncObserver } from "../core/index.ts";
import type { ServerId } from "../domain/index.ts";
import type { SevenTvChange, SevenTvPort } from "../ports/index.ts";
import type { FeedbackRouter } from "./feedback-router.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { MS_PER_SECOND } from "../time.ts";

export abstract class ServerDirectory {
  public abstract serverIds(): ServerId[];
}

/** Translates gateway events into core calls; the core owns all sync scheduling and retries. */
export class GatewayEvents {
  /** Rankings change independently of Source Sets, even on quiet Servers. */
  private static readonly TRENDING_INTERVAL_MS = 60 * 60 * MS_PER_SECOND;
  private trendingTimer: ReturnType<typeof setInterval> | undefined;
  private trendingScan: Promise<void> | undefined;
  private readonly deliveries: SyncObserver;
  private readonly pendingChanges = new Map<string, SevenTvChange>();
  private changeScan: Promise<void> | undefined;

  public constructor(
    private readonly core: SyncCore,
    feedback: FeedbackRouter,
    private readonly servers: ServerDirectory,
  ) {
    this.deliveries = (server, update) => feedback.deliverUpdate(server, update);
  }

  public serverJoined(server: ServerId): Promise<void> {
    this.queue(server);
    return this.core.syncIdle();
  }

  public async serverLeft(server: ServerId): Promise<void> {
    try {
      await this.core.removeServer(server);
    } catch (error) {
      logger.write(
        LogLevel.Error,
        `server_remove_failed operation=remove_state server=${Logger.field(server)} ${Logger.failure(error)}`,
      );
    }
  }

  public emojiChanged(server: ServerId): Promise<void> {
    this.queue(server);
    return this.core.syncIdle();
  }

  public boostChanged(server: ServerId): Promise<void> {
    this.queue(server);
    return this.core.syncIdle();
  }

  /** Filter against current membership after reading the targets, in case a Server left while we waited. */
  public async sevenTvChanged(change: SevenTvChange): Promise<void> {
    await this.queueChange(change);
    await this.core.syncIdle();
  }

  public listenToSevenTv(sevenTv: SevenTvPort): () => void {
    return sevenTv.subscribe((change) => {
      void this.queueChange(change);
    });
  }

  /** The first check runs one hour after readiness, independently of other syncs. */
  public startTrendingRefresh(): void {
    if (this.trendingTimer !== undefined) return;
    this.trendingTimer = setInterval(() => {
      this.trendingScan ??= this.scanTrending();
    }, GatewayEvents.TRENDING_INTERVAL_MS);
  }

  /** Discard outstanding lookup results without cancelling syncs already queued. */
  public stopTrendingRefresh(): void {
    clearInterval(this.trendingTimer);
    this.trendingTimer = undefined;
  }

  private async scanTrending(): Promise<void> {
    const timer = this.trendingTimer;
    try {
      const targets = await this.core.serversWithTrendingFill();
      if (this.trendingTimer === timer) this.queuePresent(targets);
    } catch (error) {
      logger.write(
        LogLevel.Error,
        `trending_refresh_failed operation=find_targets ${Logger.failure(error)}`,
      );
    } finally {
      this.trendingScan = undefined;
    }
  }

  /** Reconcile present Servers and remove state for Servers that left while the bot was offline. */
  public async catchUp(): Promise<void> {
    const present = new Set(this.servers.serverIds());
    for (const server of await this.core.storedServers()) {
      if (!present.has(server)) await this.serverLeft(server);
    }
    for (const server of present) this.queue(server);
    await this.core.syncIdle();
  }

  /** Drain target lookups and ready work without waiting for future timers. */
  public async idle(): Promise<void> {
    while (this.changeScan || this.trendingScan)
      await Promise.all([this.changeScan, this.trendingScan]);
    await this.core.syncIdle();
  }

  private queueChange(change: SevenTvChange): Promise<void> {
    const key = change.type === "set-changed" ? `set:${change.setId}` : `user:${change.userId}`;
    this.pendingChanges.set(key, change);
    this.changeScan ??= Promise.resolve().then(() => this.scanChanges());
    return this.changeScan;
  }

  private async scanChanges(): Promise<void> {
    try {
      while (this.pendingChanges.size) {
        const changes = [...this.pendingChanges.values()];
        this.pendingChanges.clear();
        try {
          this.queuePresent(await this.core.serversFollowing(changes));
        } catch (error) {
          logger.write(
            LogLevel.Error,
            `seventv_change_failed operation=find_targets ${Logger.failure(error)}`,
          );
        }
      }
    } finally {
      this.changeScan = undefined;
    }
  }

  private queuePresent(targets: readonly ServerId[]): void {
    const present = new Set(this.servers.serverIds());
    for (const server of targets) if (present.has(server)) this.queue(server);
  }

  private queue(server: ServerId): void {
    void this.core.reconcile(server, this.deliveries, "automatic").catch((error: unknown) => {
      logger.write(
        LogLevel.Error,
        `sync_failed operation=schedule server=${Logger.field(server)} ${Logger.failure(error)}`,
      );
    });
  }
}
