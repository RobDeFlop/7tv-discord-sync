import { DiscordJsAdapter } from "../adapters/discord/discordjs.ts";
import { SevenTvAdapter } from "../adapters/seventv/index.ts";
import { PostgresStore } from "../adapters/store/postgres-store.ts";
import type { Config } from "../config.ts";
import { SyncCore } from "../core/index.ts";
import { ImagePipeline } from "../image/pipeline.ts";
import { DiscordBot } from "./discordjs-bot.ts";
import { FeedbackRouter } from "./feedback-router.ts";
import { GatewayEvents } from "./gateway-events.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";

/** Wires the production adapters from the config into the sync core and the bot surface. */
export class Application {
  private readonly store: PostgresStore;
  private readonly bot: DiscordBot;
  private readonly core: SyncCore;
  private readonly events: GatewayEvents;
  private readonly unsubscribe: () => void;

  public constructor(private readonly config: Config) {
    const client = DiscordJsAdapter.createClient();
    this.store = new PostgresStore(config.databaseUrl);
    const sevenTv = new SevenTvAdapter(new ImagePipeline());
    this.core = new SyncCore(
      sevenTv,
      new DiscordJsAdapter(client),
      this.store,
      (server, operation, error) => {
        logger.write(
          LogLevel.error,
          `sync_failed operation=${operation} server=${Logger.field(server)} ${Logger.failure(error)}`,
        );
      },
    );
    const logChannel = DiscordBot.logChannel(client);
    const feedback = new FeedbackRouter(this.core, logChannel);
    this.events = new GatewayEvents(this.core, feedback, DiscordBot.servers(client));
    this.unsubscribe = this.events.listenToSevenTv(sevenTv);
    this.bot = new DiscordBot(
      client,
      this.events,
      new SlashCommandRegistry(this.core, feedback, logChannel),
    );
  }

  public async start(): Promise<void> {
    await this.store.migrate();
    await this.bot.start(this.config.discordToken);
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        void this.stop().catch((error: unknown) => {
          logger.write(
            LogLevel.error,
            `shutdown_failed operation=stop_application signal=${signal} ${Logger.failure(error)}`,
          );
          process.exit(1);
        });
      });
    }
  }

  public async stop(): Promise<void> {
    this.unsubscribe();
    await this.bot.stop();
    await this.core.stop();
    await this.events.idle();
    await this.store.close();
    process.exit(0);
  }
}
