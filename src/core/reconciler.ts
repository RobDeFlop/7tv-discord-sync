import type { QuotaShrink } from "./quota-shrink.ts";
import type { SourceSetMirror } from "./source-set-mirror.ts";
import type { SyncedServer } from "./synced-server.ts";
import type { SyncReport } from "./sync-report.ts";
import type { TrendingFill } from "./trending-fill.ts";

/** Brings a Server's emojis in line with 7TV and the stored state inside an active session. */
export class Reconciler {
  public constructor(
    private readonly quotaShrink: QuotaShrink,
    private readonly sourceSetMirror: SourceSetMirror,
    private readonly trendingFill: TrendingFill,
  ) {}

  public async reconcile(synced: SyncedServer, report: SyncReport): Promise<void> {
    // An unfinished crop replacement leaves a second Managed Emote; the older one stays.
    for (const managed of [...synced.state.managedEmotes]) {
      if (synced.state.findManaged(managed.sevenTvEmoteId) !== managed)
        await synced.removeManaged(managed, report, "replaced");
    }
    await this.quotaShrink.run(synced, report);
    await this.sourceSetMirror.run(synced, report);
    await this.trendingFill.run(synced, report);
    synced.state.problemLedger.closeReconcile(synced.state.managedEmotes);
  }
}
