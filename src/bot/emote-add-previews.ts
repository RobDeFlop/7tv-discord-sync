import type { APIEmbed } from "discord.js";
import type { RequestedEmoteProposal, SyncCore } from "../core/index.ts";
import {
  isValidEmoteName,
  type CropNudge,
  type EmoteFraming,
  type FeedbackMessage,
  type ServerId,
} from "../domain/index.ts";
import type { EmoteAddInteraction } from "./emote-add-interaction.ts";
import { embedCard } from "./embed-style.ts";
import { FeedbackRouter } from "./feedback-router.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { DiscordPort } from "../ports/index.ts";
import type {
  EmoteAddPreview,
  EmoteFramingToggle,
  EmoteNudge,
  SlashReply,
} from "./slash-request.ts";

type PreviewableProposal = Exclude<RequestedEmoteProposal, { kind: "refused" }>;

interface EmoteAddSession {
  serverId: ServerId;
  userId: string;
  commandPath: string;
  expiresAt: number;
  fullFrame: PreviewableProposal;
}

interface PendingEmoteAdd {
  session: EmoteAddSession;
  proposal: PreviewableProposal;
  framing: EmoteFraming;
  timer: ReturnType<typeof setTimeout>;
}

export class EmoteAddPreviews {
  /** Five minutes: an unanswered preview then releases the images it holds. */
  private static readonly PREVIEW_TTL_MS = 300_000;
  /** Window directions and their buttons, looked up both ways. */
  private static readonly NUDGES: readonly (readonly [CropNudge, EmoteNudge])[] = [
    ["left", "nudge-left"],
    ["right", "nudge-right"],
    ["up", "nudge-up"],
    ["down", "nudge-down"],
  ];
  private readonly pending = new Map<string, PendingEmoteAdd>();

  public constructor(private readonly core: Pick<SyncCore, "addEmote" | "prepareEmoteCrop">) {}

  public open(
    serverId: ServerId,
    userId: string,
    commandPath: string,
    proposal: RequestedEmoteProposal,
  ): SlashReply {
    if (proposal.kind === "refused")
      return { kind: "embed", embed: FeedbackRouter.card([proposal.feedback]) };

    const session = {
      serverId,
      userId,
      commandPath,
      expiresAt: Date.now() + EmoteAddPreviews.PREVIEW_TTL_MS,
      fullFrame: proposal,
    };
    const preview = EmoteAddPreviews.render(session, proposal, "full-frame");
    this.activate(preview, session, proposal, "full-frame");
    return { kind: "emote-add-preview", preview };
  }

  public async handleInteraction(request: EmoteAddInteraction): Promise<void> {
    if (!request.isAdministrator)
      return request.reply(
        FeedbackRouter.refusal("Only members with the Administrator permission can add emotes."),
      );
    const { previewId } = request;
    const pending = this.pending.get(previewId);
    if (
      !pending ||
      pending.session.expiresAt <= Date.now() ||
      pending.session.serverId !== request.serverId ||
      pending.session.userId !== request.userId
    ) {
      return request.reply(EmoteAddPreviews.inactive());
    }

    const { action } = request;
    const { proposal, session } = pending;
    switch (action.kind) {
      case "square-crop":
      case "full-frame":
        if (
          !session.fullFrame.cropWindow ||
          (action.kind === "square-crop") !== (pending.framing === "full-frame")
        ) {
          return request.reply(EmoteAddPreviews.inactive());
        }
        this.claim(previewId, pending);
        return this.changeFraming(request, session, action.kind);
      case "nudge-left":
      case "nudge-right":
      case "nudge-up":
      case "nudge-down": {
        const button = action.kind;
        const direction = EmoteAddPreviews.NUDGES.find(
          ([, candidate]) => candidate === button,
        )?.[0];
        const nudged =
          pending.framing === "full-frame" || !direction
            ? undefined
            : proposal.cropWindow?.nudge(direction);
        if (!nudged) return request.reply(EmoteAddPreviews.inactive());
        this.claim(previewId, pending);
        return this.changeFraming(request, session, nudged.framing);
      }
      default:
        // The remaining actions are handled below.
        break;
    }
    if (action.kind === "cancel") {
      this.claim(previewId, pending);
      return request.reply(
        embedCard({
          tone: "neutral",
          title: "Cancelled",
          description: "No emote was added.",
        }),
      );
    }
    if (proposal.kind === "not-importable")
      return request.reply(FeedbackRouter.refusal("The image shown cannot be imported."));
    if ((proposal.kind === "replace") !== (action.kind === "replace"))
      return request.reply(EmoteAddPreviews.inactive());
    if (action.kind === "name") return request.showNameForm(proposal.emote.name);
    if (action.kind === "submit" && !isValidEmoteName(action.name)) {
      return request.reply(
        FeedbackRouter.refusal(
          "Use 2–32 characters: only letters (A–Z), numbers, and underscores. Click **Choose name** on the preview to try again.",
        ),
      );
    }

    this.claim(previewId, pending);
    const name = action.kind === "submit" ? action.name : undefined;
    await request.defer();
    let reply: APIEmbed;
    try {
      const { feedback } = await this.core.addEmote(session.serverId, proposal, name);
      reply = FeedbackRouter.card(
        feedback.map((message) => EmoteAddPreviews.withRetry(message, session.commandPath)),
      );
    } catch (error) {
      const server = Logger.field(session.serverId);
      const command = Logger.field(session.commandPath);
      logger.write(
        LogLevel.Error,
        `emote_confirmation_failed operation=apply_requested_emote server=${server} command=${command} ${Logger.failure(error)}`,
      );
      reply = FeedbackRouter.refusal(
        `Something went wrong. Run \`/${session.commandPath}\` again to retry.`,
      );
    }
    await request.reply(reply);
  }

  /** Tell the admin how to retry a failed confirmation; reasons that need no new request keep the core's text. */
  private static withRetry(message: FeedbackMessage, commandPath: string): FeedbackMessage {
    const ending = EmoteAddPreviews.retryEnding(message.reason);
    return ending
      ? { ...message, text: `${message.text} Run \`/${commandPath}\` again ${ending}` }
      : message;
  }

  private static retryEnding(reason: FeedbackMessage["reason"]): string | undefined {
    switch (reason) {
      case "emote-name-taken":
        return "and choose another name.";
      case "emote-name-changed":
        return "to review the name.";
      case "emote-promotion-unavailable":
      case "emote-crop-unavailable":
        return "to start over.";
      case "emote-slot-changed":
        return "to review the slot.";
      case undefined:
        return undefined;
      default: {
        // A new feedback reason must choose its retry ending (or none) here to compile.
        const unhandled: never = reason;
        return unhandled;
      }
    }
  }

  private async changeFraming(
    request: EmoteAddInteraction,
    session: EmoteAddSession,
    framing: EmoteFraming,
  ): Promise<void> {
    await request.showPreviewUpdating();
    let proposal: RequestedEmoteProposal;
    try {
      proposal =
        framing === "full-frame"
          ? session.fullFrame
          : await this.core.prepareEmoteCrop(session.serverId, session.fullFrame.emote, framing);
    } catch (error) {
      logger.write(
        LogLevel.Error,
        `emote_crop_failed operation=prepare_preview server=${Logger.field(session.serverId)} ${Logger.failure(error)}`,
      );
      return request.updatePreview({
        kind: "embed",
        embed: FeedbackRouter.refusal(
          `Could not prepare the crop. Run \`/${session.commandPath}\` again to retry.`,
        ),
      });
    }
    if (session.expiresAt <= Date.now())
      return request.updatePreview({ kind: "embed", embed: EmoteAddPreviews.inactive() });
    if (proposal.kind === "refused")
      return request.updatePreview({
        kind: "embed",
        embed: FeedbackRouter.card([proposal.feedback]),
      });
    const preview = EmoteAddPreviews.render(session, proposal, framing);
    await request.updatePreview({ kind: "emote-add-preview", preview });
    this.activate(preview, session, proposal, framing);
  }

  private static render(
    session: EmoteAddSession,
    proposal: PreviewableProposal,
    framing: EmoteFraming,
  ): EmoteAddPreview {
    const { emote, previewImage: image } = proposal;
    const framingToggle: EmoteFramingToggle | undefined = session.fullFrame.cropWindow
      ? framing === "full-frame"
        ? "square-crop"
        : "full-frame"
      : undefined;
    const nudges =
      framing === "full-frame"
        ? undefined
        : (proposal.cropWindow?.nudges.flatMap((direction) =>
            EmoteAddPreviews.NUDGES.filter(([candidate]) => candidate === direction).map(
              ([, button]) => button,
            ),
          ) ?? []);
    const preview = {
      emoteUrl: `https://7tv.app/emotes/${emote.id}`,
      originalName: emote.name,
      image,
      framingToggle,
      nudges,
    };
    if (proposal.kind === "not-importable") {
      return {
        ...preview,
        kind: "blocked",
        id: framingToggle ? crypto.randomUUID() : undefined,
        importError: `This image cannot be imported: it exceeds Discord's ${DiscordPort.EMOJI_MAX_KB} KB emoji limit after conversion.`,
      };
    }
    const replacementLabel =
      proposal.kind === "replace"
        ? `${proposal.deleteFirst ? "Delete and replace" : "Replace"} ${proposal.defaultName}`
        : undefined;
    return {
      ...preview,
      kind: "ready",
      replacementLabel,
      id: crypto.randomUUID(),
      defaultName: proposal.defaultName,
      slotNotice: proposal.slotNotice,
    };
  }

  private activate(
    preview: EmoteAddPreview,
    session: EmoteAddSession,
    proposal: PreviewableProposal,
    framing: EmoteFraming,
  ): void {
    const { id } = preview;
    const remaining = session.expiresAt - Date.now();
    if (!id || remaining <= 0) return;
    const timer = setTimeout(() => this.pending.delete(id), remaining);
    timer.unref();
    this.pending.set(id, { session, proposal, framing, timer });
  }

  /** Only one action may consume a displayed revision. New controls activate only after its edit completes. */
  private claim(id: string, pending: PendingEmoteAdd): void {
    this.pending.delete(id);
    clearTimeout(pending.timer);
  }

  private static inactive(): APIEmbed {
    return FeedbackRouter.refusal(
      "This emote preview is no longer active. Run `/emote add` again or repeat `/emote search` to start over.",
    );
  }
}
