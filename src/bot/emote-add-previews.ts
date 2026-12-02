import type { APIEmbed } from "discord.js";
import type { RequestedEmoteProposal, SyncCore } from "../core/index.ts";
import { EmoteNamer, type EmoteFraming, type FeedbackMessage, type ServerId } from "../domain/index.ts";
import type { EmoteAddInteraction } from "./emote-add-interaction.ts";
import type { EmoteAddPreview, EmoteFramingToggle, EmoteNudge } from "./emote-add-preview.ts";
import { EmbedStyle } from "./embed-style.ts";
import { FeedbackRouter } from "./feedback-router.ts";
import { Logger, LogLevel } from "./logger.ts";
import { SlashReplies, type SlashReply } from "./slash-request.ts";

type PreviewPreparation = Exclude<RequestedEmoteProposal, { kind: "refused" }>;

interface EmoteAddSession {
  serverId: ServerId;
  userId: string;
  commandPath: string;
  expiresAt: number;
  fullFrame: PreviewPreparation;
}

interface PendingEmoteAdd {
  session: EmoteAddSession;
  preparation: PreviewPreparation;
  framing: EmoteFraming;
  timer: ReturnType<typeof setTimeout>;
}

export class EmoteAddPreviews {
  private static readonly PREVIEW_TTL_MS = 5 * 60_000;
  private readonly pending = new Map<string, PendingEmoteAdd>();

  public constructor(private readonly core: Pick<SyncCore, "addEmote" | "prepareEmoteCrop">) {}

  public open(serverId: ServerId, userId: string, commandPath: string, preparation: RequestedEmoteProposal): SlashReply {
    if (preparation.kind === "refused") return SlashReplies.embed(FeedbackRouter.card([preparation.feedback]));

    const session = { serverId, userId, commandPath, expiresAt: Date.now() + EmoteAddPreviews.PREVIEW_TTL_MS, fullFrame: preparation };
    const preview = EmoteAddPreviews.render(session, preparation, "full-frame");
    this.activate(preview, session, preparation, "full-frame");
    return SlashReplies.preview(preview);
  }

  public async handleInteraction(request: EmoteAddInteraction): Promise<void> {
    if (!request.isAdministrator) return request.reply(FeedbackRouter.refusal("Only members with the Administrator permission can add emotes."));
    const { previewId } = request;
    const pending = this.pending.get(previewId);
    if (!pending || pending.session.expiresAt <= Date.now() || pending.session.serverId !== request.serverId || pending.session.userId !== request.userId) {
      return request.reply(EmoteAddPreviews.inactive());
    }

    const { action } = request;
    const { preparation, session } = pending;
    switch (action.kind) {
      case "square-crop":
      case "full-frame":
        if (!session.fullFrame.cropWindow || (action.kind === "square-crop") !== (pending.framing === "full-frame")) {
          return request.reply(EmoteAddPreviews.inactive());
        }
        this.claim(previewId, pending);
        return this.changeFraming(request, session, action.kind);
      case "nudge-left":
      case "nudge-right":
      case "nudge-up":
      case "nudge-down": {
        const { cropWindow } = preparation;
        if (pending.framing === "full-frame" || !cropWindow || !EmoteAddPreviews.nudges(cropWindow).includes(action.kind)) {
          return request.reply(EmoteAddPreviews.inactive());
        }
        const step = Math.ceil(cropWindow.maxOffset / 4);
        const delta = action.kind === "nudge-left" || action.kind === "nudge-up" ? -step : step;
        const offset = Math.max(0, Math.min(cropWindow.maxOffset, cropWindow.offset + delta));
        this.claim(previewId, pending);
        return this.changeFraming(request, session, { offset });
      }
    }
    if (action.kind === "cancel") {
      this.claim(previewId, pending);
      return request.reply(EmbedStyle.card({ tone: "neutral", title: "Cancelled", description: "No emote was added." }));
    }
    if (preparation.kind === "not-importable") return request.reply(FeedbackRouter.refusal("The image shown cannot be imported."));
    if ((preparation.kind === "replace") !== (action.kind === "replace")) return request.reply(EmoteAddPreviews.inactive());
    if (action.kind === "name") return request.showNameForm(preparation.emote.name);
    if (action.kind === "submit" && !EmoteNamer.isValid(action.name)) {
      return request.reply(FeedbackRouter.refusal("Use 2–32 characters: only letters (A–Z), numbers, and underscores. Click **Choose name** on the preview to try again."));
    }

    this.claim(previewId, pending);
    const name = action.kind === "submit" ? action.name : undefined;
    await request.defer();
    let reply: APIEmbed;
    try {
      const { feedback } = await this.core.addEmote(session.serverId, preparation, name);
      reply = FeedbackRouter.card(feedback.map((message) => EmoteAddPreviews.withRetry(message, session.commandPath)));
    } catch (error) {
      const server = Logger.field(session.serverId);
      const command = Logger.field(session.commandPath);
      Logger.write(LogLevel.error, `emote_confirmation_failed operation=apply_requested_emote server=${server} command=${command} ${Logger.failure(error)}`);
      reply = FeedbackRouter.refusal(`Something went wrong. Run \`/${session.commandPath}\` again to retry.`);
    }
    await request.reply(reply);
  }

  /** Tell the admin how to retry a failed confirmation; reasons that need no new request keep the core's text. */
  private static withRetry(message: FeedbackMessage, commandPath: string): FeedbackMessage {
    const ending = EmoteAddPreviews.retryEnding(message.reason);
    return ending ? { ...message, text: `${message.text} Run \`/${commandPath}\` again ${ending}` } : message;
  }

  private static retryEnding(reason: FeedbackMessage["reason"]): string | undefined {
    switch (reason) {
      case "emote-name-taken": return "and choose another name.";
      case "emote-name-changed": return "to review the name.";
      case "emote-promotion-unavailable":
      case "emote-crop-unavailable": return "to start over.";
      case "emote-slot-changed": return "to review the slot.";
      case undefined: return undefined;
    }
  }

  private async changeFraming(request: EmoteAddInteraction, session: EmoteAddSession, framing: EmoteFraming): Promise<void> {
    await request.showPreviewUpdating();
    let preparation: RequestedEmoteProposal;
    try {
      preparation = framing === "full-frame" ? session.fullFrame : await this.core.prepareEmoteCrop(session.serverId, session.fullFrame.emote, framing);
    } catch (error) {
      Logger.write(LogLevel.error, `emote_crop_failed operation=prepare_preview server=${Logger.field(session.serverId)} ${Logger.failure(error)}`);
      return request.updatePreview(SlashReplies.embed(FeedbackRouter.refusal(`Could not prepare the crop. Run \`/${session.commandPath}\` again to retry.`)));
    }
    if (session.expiresAt <= Date.now()) return request.updatePreview(SlashReplies.embed(EmoteAddPreviews.inactive()));
    if (preparation.kind === "refused") return request.updatePreview(SlashReplies.embed(FeedbackRouter.card([preparation.feedback])));
    const preview = EmoteAddPreviews.render(session, preparation, framing);
    await request.updatePreview(SlashReplies.preview(preview));
    this.activate(preview, session, preparation, framing);
  }

  private static render(session: EmoteAddSession, preparation: PreviewPreparation, framing: EmoteFraming): EmoteAddPreview {
    const { emote, previewImage: image } = preparation;
    const framingToggle: EmoteFramingToggle | undefined = session.fullFrame.cropWindow ? (framing === "full-frame" ? "square-crop" : "full-frame") : undefined;
    const nudges = framing === "full-frame" ? undefined : EmoteAddPreviews.nudges(preparation.cropWindow);
    const preview = { emoteUrl: `https://7tv.app/emotes/${emote.id}`, originalName: emote.name, image, framingToggle, nudges };
    if (preparation.kind === "not-importable") {
      return {
        ...preview,
        id: framingToggle ? crypto.randomUUID() : undefined,
        importError: "This image cannot be imported: it exceeds Discord's 256 KB emoji limit after conversion.",
      };
    }
    const replacementLabel = preparation.kind === "replace" ? `${preparation.deleteFirst ? "Delete and replace" : "Replace"} ${preparation.defaultName}` : undefined;
    return { ...preview, replacementLabel, id: crypto.randomUUID(), defaultName: preparation.defaultName, slotNotice: preparation.slotNotice };
  }

  private static nudges(cropWindow: PreviewPreparation["cropWindow"]): readonly EmoteNudge[] {
    if (!cropWindow) return [];
    const { axis, offset, maxOffset } = cropWindow;
    const nudges: EmoteNudge[] = [];
    if (offset > 0) nudges.push(axis === "horizontal" ? "nudge-left" : "nudge-up");
    if (offset < maxOffset) nudges.push(axis === "horizontal" ? "nudge-right" : "nudge-down");
    return nudges;
  }

  private activate(preview: EmoteAddPreview, session: EmoteAddSession, preparation: PreviewPreparation, framing: EmoteFraming): void {
    const { id } = preview;
    const remaining = session.expiresAt - Date.now();
    if (!id || remaining <= 0) return;
    const timer = setTimeout(() => this.pending.delete(id), remaining);
    timer.unref();
    this.pending.set(id, { session, preparation, framing, timer });
  }

  /** Only one action may consume a displayed revision. New controls activate only after its edit completes. */
  private claim(id: string, pending: PendingEmoteAdd): void {
    this.pending.delete(id);
    clearTimeout(pending.timer);
  }

  private static inactive(): APIEmbed {
    return FeedbackRouter.refusal("This emote preview is no longer active. Run `/emote add` again or repeat `/search` to start over.");
  }
}
