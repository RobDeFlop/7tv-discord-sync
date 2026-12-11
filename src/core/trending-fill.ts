import type { SevenTvEmoteId } from "../domain/index.ts";
import type { SevenTvPort } from "../ports/index.ts";
import type { SlotAcquisition } from "./slot-acquisition.ts";
import type { SyncReport } from "./sync-report.ts";
import type { SyncedServer } from "./synced-server.ts";

/**
 * Remove Trending Fill emotes that left the trending list, then fill the slots
 * nothing of higher Precedence needs, in trending order. Never displaces
 * anything. When Trending Fill is off, remove every Trending Fill emote.
 */
export class TrendingFill {
  /** How many trending emotes to ask 7TV for. A Trending Fill emote ranked lower has left the list. */
  private static readonly CANDIDATES = 150;

  public constructor(
    private readonly sevenTv: SevenTvPort,
    private readonly allocator: SlotAcquisition,
  ) {}

  public async run(synced: SyncedServer, report: SyncReport): Promise<void> {
    if (!synced.state.trending.enabled) {
      await this.removeAll(synced, report);
    } else {
      await this.fill(synced, report);
    }
  }

  private async removeAll(synced: SyncedServer, report: SyncReport): Promise<void> {
    for (const managed of synced.state.managedOfTier("trending")) {
      await synced.removeManaged(managed, report, "trending-off");
    }
  }

  private async fill(synced: SyncedServer, report: SyncReport): Promise<void> {
    const { state } = synced;
    const trending = await this.sevenTv.getTrending(state.trending.period, TrendingFill.CANDIDATES);
    // An empty answer is more likely a 7TV fault than a real list, so it removes nothing.
    if (trending.length === 0 && state.managedOfTier("trending").length > 0) {
      report.say(
        "warning",
        "7TV returned no trending emotes; the sync left Trending Fill unchanged.",
      );
      return;
    }
    await this.removeDeparted(synced, report, new Set(trending.map((e) => e.id)));
    for (const emote of trending) {
      if (state.findManaged(emote.id)) continue;
      const outcome = await this.allocator.acquire(synced, report, { emote, tier: "trending" });
      if (outcome.kind === "failed") throw outcome.error;
    }
  }

  private async removeDeparted(
    synced: SyncedServer,
    report: SyncReport,
    listed: Set<SevenTvEmoteId>,
  ): Promise<void> {
    for (const managed of synced.state.managedOfTier("trending")) {
      if (listed.has(managed.sevenTvEmoteId)) continue;
      await synced.removeManaged(managed, report, "removed");
    }
  }
}
