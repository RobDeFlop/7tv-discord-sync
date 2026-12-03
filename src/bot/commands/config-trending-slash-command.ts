import { SetTrendingCommand, type SyncObserver } from "../../core/index.ts";
import type { ServerId, TrendingPeriod } from "../../domain/index.ts";
import { BackgroundSyncCommand } from "../background-sync-command.ts";
import { SlashOptionError, type SlashOption } from "../slash-command.ts";
import type { SlashRequest } from "../slash-request.ts";

/** /config trending <on|off> [period] */
export class ConfigTrendingSlashCommand extends BackgroundSyncCommand {
  private static readonly PERIODS = ["day", "week", "month", "all-time"] as const satisfies readonly TrendingPeriod[];
  public readonly path = "config trending";
  public readonly description = "Fill free slots with trending 7TV emotes";
  public override readonly options: ReadonlyArray<SlashOption> = [
    { name: "state", description: "Turn Trending Fill on or off", type: "string", required: true, choices: ["on", "off"] },
    {
      name: "period",
      description: "Trending period (week until you set another; leave empty to keep yours)",
      type: "string",
      choices: ConfigTrendingSlashCommand.PERIODS,
    },
  ];

  protected override validate(request: SlashRequest): void {
    ConfigTrendingSlashCommand.parse(request);
  }

  protected override async schedule(server: ServerId, request: SlashRequest, observer: SyncObserver): Promise<void> {
    const { enabled, period } = ConfigTrendingSlashCommand.parse(request);
    await this.core.apply(server, new SetTrendingCommand(enabled, period), observer);
  }

  private static parse(request: SlashRequest): { enabled: boolean; period: TrendingPeriod | undefined } {
    const state = request.option("state");
    if (state !== "on" && state !== "off") throw new SlashOptionError("Choose on or off for Trending Fill.");
    const period = request.option("period");
    if (period === undefined) return { enabled: state === "on", period };
    if (!ConfigTrendingSlashCommand.isPeriod(period)) throw new SlashOptionError("Invalid Trending Fill period. Choose day, week, month, or all-time.");
    return { enabled: state === "on", period };
  }

  private static isPeriod(value: unknown): value is TrendingPeriod {
    return ConfigTrendingSlashCommand.PERIODS.some((period) => period === value);
  }
}
