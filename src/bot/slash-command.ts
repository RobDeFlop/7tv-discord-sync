import type { SyncCore, Command } from "../core/index.ts";
import { DomainError, type ServerId } from "../domain/index.ts";
import { FeedbackRouter } from "./feedback-router.ts";
import { Logger, LogLevel } from "../logger.ts";
import type { SlashReply, SlashRequest } from "./slash-request.ts";

export interface SlashOption {
  name: string;
  description: string;
  type: "string" | "boolean" | "channel";
  required?: boolean;
  choices?: ReadonlyArray<string>;
}

/** A slash option that is missing or invalid. It is Discord input, not a domain rule, so it carries a plain message for the admin. */
export class SlashOptionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SlashOptionError";
  }
}

/**
 * A slash command. The base class makes sure only administrators in a Server run it and that
 * every answer is ephemeral; subclasses translate the request into a core call.
 */
export abstract class SlashCommand {
  /** Command path: "sync", or "emote add" for a subcommand. */
  public abstract readonly path: string;
  public abstract readonly description: string;
  public readonly options: ReadonlyArray<SlashOption> = [];

  public constructor(protected readonly core: SyncCore) {}

  public async handle(request: SlashRequest): Promise<void> {
    const server = request.serverId;
    if (server === null)
      return request.reply({
        kind: "embed",
        embed: FeedbackRouter.refusal("This command only works in a Server."),
      });
    if (!request.isAdministrator)
      return request.reply({
        kind: "embed",
        embed: FeedbackRouter.refusal(
          "Only members with the Administrator permission can use this command.",
        ),
      });
    await request.defer();
    try {
      const reply = await this.run(server, request);
      if (reply !== undefined) await request.reply(reply);
    } catch (err) {
      if (err instanceof SlashOptionError) {
        // Discord enforces required options and choices, so this points to stale command registration or a wrong option name.
        Logger.write(
          LogLevel.warn,
          `slash_option_rejected command=${Logger.field(this.path)} server=${Logger.field(server)} reason=${Logger.field(err.message)}`,
        );
        return request.reply({ kind: "embed", embed: FeedbackRouter.refusal(err.message) });
      }
      if (err instanceof DomainError)
        return request.reply({ kind: "embed", embed: FeedbackRouter.card([err.toFeedback()]) });
      Logger.write(
        LogLevel.error,
        `slash_command_failed operation=run_command command=${Logger.field(this.path)} server=${Logger.field(server)} ${Logger.failure(err)}`,
      );
      await request.reply({
        kind: "embed",
        embed: FeedbackRouter.refusal("Something went wrong. Try again in a moment."),
      });
    }
  }

  /** Do the work and return the ephemeral reply. Check options first and throw `SlashOptionError` before any reply or sync is queued. */
  // biome-ignore lint/suspicious/noConfusingVoidType: the return type is part of the public override contract.
  protected abstract run(server: ServerId, request: SlashRequest): Promise<SlashReply | void>;

  protected async apply(server: ServerId, command: Command): Promise<SlashReply> {
    return {
      kind: "embed",
      embed: FeedbackRouter.card((await this.core.apply(server, command)).feedback),
    };
  }

  protected requiredString(request: SlashRequest, name: string): string {
    const value = request.stringOption(name);
    if (value === null)
      throw new SlashOptionError(`Add the \`${name}\` option and run the command again.`);
    return value;
  }
}
