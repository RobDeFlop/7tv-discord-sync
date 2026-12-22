import {
  EmoteAddCropUnavailableError,
  EmoteAddNameConflictError,
  EmoteAddPromotionUnavailableError,
  uniqueEmoteName,
  QuotaFullError,
  ServerQuotas,
  type DiscordEmoji,
  type DiscordEmojiId,
  type EmojiImage,
  type EmoteFraming,
  type FeedbackMessage,
  type ManagedEmote,
  type SevenTvEmote,
  type SquareCropWindow,
} from "../domain/index.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { DiscordPort, RateLimitError, type ImageResult, type SevenTvPort } from "../ports/index.ts";
import { SlotAcquisition } from "./slot-acquisition.ts";
import type { SyncReport } from "./sync-report.ts";
import type { SyncedServer } from "./synced-server.ts";

interface ProposalPreviewFields {
  readonly emote: SevenTvEmote;
  /** The image the admin sees. For an upload or replacement these exact bytes are what gets uploaded. */
  readonly previewImage: EmojiImage;
  readonly cropWindow?: SquareCropWindow;
  /** Every crop candidate side by side; present only on the full-frame proposal of non-square artwork. */
  readonly cropSheet?: EmojiImage;
}

interface ConfirmableProposalFields extends ProposalPreviewFields {
  readonly defaultName: string;
  readonly slotNotice?: string;
}

/** Add the emote. If it is already a Managed Emote when confirmed, it is promoted in place instead. */
export interface UploadProposal extends ConfirmableProposalFields {
  readonly kind: "upload";
  readonly framing: EmoteFraming;
  /** The Managed Emote the admin saw lose its Slot, if any. */
  readonly approvedDisplacement: DiscordEmojiId | null;
  readonly defaultNameWasSuffixed: boolean;
}

/** Make the existing Managed Emote with this Discord ID a Requested Emote, keeping its image. */
export interface PromoteProposal extends ConfirmableProposalFields {
  readonly kind: "promote";
  readonly discordEmojiId: DiscordEmojiId;
}

/** Explicit approval applies only to this Discord ID and the deletion order shown. */
export interface ReplaceProposal extends ConfirmableProposalFields {
  readonly kind: "replace";
  readonly framing: EmoteFraming;
  readonly originalId: DiscordEmojiId;
  readonly deleteFirst: boolean;
}

/** The image cannot be turned into a Discord emoji, but it can still be shown (and perhaps cropped). */
export interface NotImportableProposal extends ProposalPreviewFields {
  readonly kind: "not-importable";
  readonly reason: "too-large";
}

/** Nothing can be previewed; the admin gets only this feedback. */
export interface RefusedProposal {
  readonly kind: "refused";
  readonly feedback: FeedbackMessage;
}

export type ConfirmableEmoteProposal = UploadProposal | PromoteProposal | ReplaceProposal;
export type RequestedEmoteProposal =
  | ConfirmableEmoteProposal
  | NotImportableProposal
  | RefusedProposal;

/**
 * Owns a Requested Emote proposal from preview to confirm. `prepare` reads, never writes.
 * `confirm` runs in the Server session and rechecks everything the preview relied on.
 */
export class RequestedEmoteProposals {
  public constructor(
    private readonly sevenTv: SevenTvPort,
    private readonly allocator: SlotAcquisition,
  ) {}

  public async prepare(
    synced: SyncedServer,
    emote: SevenTvEmote,
    framing: EmoteFraming,
  ): Promise<RequestedEmoteProposal> {
    const managed = synced.state.findManaged(emote.id);
    const existing = managed ? synced.emojiOf(managed) : undefined;
    const result = await this.sevenTv
      .downloadImage(emote.id, framing, { cropSheet: true })
      .catch((error: unknown): ImageResult => {
        if (!existing) throw error;
        logger.write(
          LogLevel.Warn,
          `emote_image_fallback operation=prepare_preview server=${Logger.field(synced.id)} emote=${Logger.field(emote.id)} ${Logger.failure(error)}`,
        );
        return { ok: false, reason: "unavailable" };
      });
    // Copy what the caller still holds, so later changes to it cannot alter what confirm uploads.
    const snapshot = { ...emote };
    if (!result.ok) return this.unimportable(synced, snapshot, framing, result);
    const image = RequestedEmoteProposals.copyImage(result.image);
    const cropSheet = RequestedEmoteProposals.copySheet(result.cropSheet);

    const appliedFraming =
      typeof framing === "object" && result.cropWindow ? result.cropWindow.framing : framing;
    if (managed && existing && framing !== "full-frame") {
      if (!result.cropWindow)
        return { kind: "refused", feedback: new EmoteAddCropUnavailableError().toFeedback() };
      const plan = await RequestedEmoteProposals.replacementPlan(synced, managed, image);
      if (plan === "blocked") {
        return {
          kind: "refused",
          feedback: {
            level: "error",
            text: "Replacing this emoji would not free a usable slot. Free a slot and try again.",
          },
        };
      }
      const deleteFirst = plan === "delete-first";
      return {
        kind: "replace",
        emote: snapshot,
        previewImage: image,
        cropWindow: result.cropWindow,
        cropSheet,
        defaultName: existing.name,
        framing: appliedFraming,
        originalId: existing.id,
        deleteFirst,
        slotNotice: deleteFirst
          ? `The quota is full. Confirming deletes ${existing.name} before uploading this crop with a new Discord ID. If the upload fails, I will try to restore its image, not its old ID.`
          : `Confirming uploads this crop with a new Discord ID, then deletes the old ${existing.name}.`,
      };
    }
    const slot = existing ? undefined : await this.allocator.preview(synced, emote);
    return {
      kind: "upload",
      emote: snapshot,
      previewImage: image,
      cropWindow: result.cropWindow,
      cropSheet,
      defaultName: slot?.name ?? existing?.name ?? emote.name,
      framing: appliedFraming,
      approvedDisplacement: slot?.displace ?? null,
      defaultNameWasSuffixed: slot?.suffixed ?? false,
      slotNotice: slot?.notice,
    };
  }

  /** Run in the active Server session. Throws a domain error when the preview no longer holds. */
  public async confirm(
    synced: SyncedServer,
    report: SyncReport,
    proposal: ConfirmableEmoteProposal,
    name: string | undefined,
  ): Promise<void> {
    switch (proposal.kind) {
      case "upload":
        return this.confirmUpload(synced, report, proposal, name);
      case "promote":
        return this.confirmPromote(synced, report, proposal, name);
      case "replace":
        return this.confirmReplacement(synced, report, proposal);
      default: {
        const unreachable: never = proposal;
        throw new Error(`Unhandled Requested Emote proposal: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  /** The 7TV image is unusable: fall back to the emoji already on the Server, show an oversized image, or give up. */
  private async unimportable(
    synced: SyncedServer,
    emote: SevenTvEmote,
    framing: EmoteFraming,
    result: Extract<ImageResult, { ok: false }>,
  ): Promise<RequestedEmoteProposal> {
    const managed = synced.state.findManaged(emote.id);
    const existing = managed ? synced.emojiOf(managed) : undefined;
    const cropWindow = result.reason === "too-large" ? result.cropWindow : undefined;
    const cropSheet =
      result.reason === "too-large"
        ? RequestedEmoteProposals.copySheet(result.cropSheet)
        : undefined;
    if (existing && framing === "full-frame") {
      const previewImage = await synced.downloadEmojiImage(existing);
      if (previewImage)
        return {
          kind: "promote",
          emote,
          previewImage,
          cropWindow,
          cropSheet,
          defaultName: existing.name,
          discordEmojiId: existing.id,
        };
    }
    if (result.reason === "too-large")
      return {
        kind: "not-importable",
        reason: result.reason,
        emote,
        previewImage: RequestedEmoteProposals.copyImage(result.previewImage),
        cropWindow,
        cropSheet,
      };
    const { message } = SlotAcquisition.imageFailure(emote, result.reason);
    return {
      kind: "refused",
      feedback: { level: "error", text: `Could not preview this emote. ${message}` },
    };
  }

  private async confirmUpload(
    synced: SyncedServer,
    report: SyncReport,
    proposal: UploadProposal,
    name: string | undefined,
  ): Promise<void> {
    const { emote } = proposal;
    const existing = synced.state.findManaged(emote.id);
    if (existing) {
      if (proposal.framing !== "full-frame") throw new EmoteAddCropUnavailableError();
      if (name === undefined)
        RequestedEmoteProposals.requireName(synced.emojiOf(existing), proposal.defaultName);
      return this.promote(synced, report, existing, name);
    }

    const approvedName = name ?? proposal.defaultName;
    const outcome = await this.allocator.acquire(synced, report, {
      emote,
      tier: "requested",
      approved: {
        image: proposal.previewImage,
        approvedName,
        approvedDisplacement: proposal.approvedDisplacement,
        suffixedFrom:
          name === undefined && proposal.defaultNameWasSuffixed ? emote.name : undefined,
      },
    });
    switch (outcome.kind) {
      case "failed":
        throw outcome.error;
      case "pending":
        throw new QuotaFullError(outcome.quota, emote.name);
      case "placed":
        synced.state.addRequestedEmote({
          sevenTvEmoteId: emote.id,
          requestedName: approvedName,
          ...(proposal.framing !== "full-frame" ? { framing: proposal.framing } : {}),
        });
        report.say("info", `Added ${outcome.name}.`);
        return;
      case "skipped":
        // Only syncs without an approved image skip an emote, so a confirmed upload never gets here.
        return;
      default: {
        const unreachable: never = outcome;
        throw new Error(`Unhandled slot acquisition outcome: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  private async confirmPromote(
    synced: SyncedServer,
    report: SyncReport,
    proposal: PromoteProposal,
    name: string | undefined,
  ): Promise<void> {
    const existing = RequestedEmoteProposals.requireSameEmoji(
      synced.state.findManaged(proposal.emote.id),
      proposal.discordEmojiId,
      new EmoteAddPromotionUnavailableError(),
    );
    if (name === undefined)
      RequestedEmoteProposals.requireName(synced.emojiOf(existing), proposal.defaultName);
    return this.promote(synced, report, existing, name);
  }

  /** Already managed: promote it to Requested and apply the approved name, if any. */
  private async promote(
    synced: SyncedServer,
    report: SyncReport,
    existing: ManagedEmote,
    name: string | undefined,
  ): Promise<void> {
    if (name !== undefined) await this.allocator.rename(synced, report, existing, name, true);
    synced.promote(existing, name, report);
  }

  private async confirmReplacement(
    synced: SyncedServer,
    report: SyncReport,
    proposal: ReplaceProposal,
  ): Promise<void> {
    const { originalId, defaultName: name, emote, framing, previewImage: image } = proposal;
    const original = RequestedEmoteProposals.requireSameEmoji(
      synced.state.findManaged(emote.id),
      originalId,
      new EmoteAddCropUnavailableError(),
    );
    const emoji = synced.emojiOf(original);
    RequestedEmoteProposals.requireName(emoji, name);
    if (uniqueEmoteName(name, synced.emojiNamesExcept(originalId)).suffixed)
      throw EmoteAddNameConflictError.taken(name);
    const plan = await RequestedEmoteProposals.replacementPlan(synced, original, image);
    const identity = {
      sevenTvEmoteId: emote.id,
      tier: "requested",
      quota: ServerQuotas.quotaOf(image.animated),
    } as const;
    if (plan === "room") {
      const outcome = await synced.replaceManaged(original, { name, image, identity }, report);
      switch (outcome.kind) {
        case "kept-original-with-orphan":
        case "kept-original":
          if (outcome.kind === "kept-original-with-orphan") {
            report.say(
              "error",
              `Replacement did not finish. The next sync deletes the extra emoji ${outcome.orphan.name} (ID ${outcome.orphan.id}).`,
            );
            RequestedEmoteProposals.logFailure(synced, "cleanup_replacement", outcome.cleanupCause);
            RequestedEmoteProposals.rethrowRateLimit(outcome.cleanupCause);
          }
          RequestedEmoteProposals.logFailure(synced, "delete_original", outcome.cause);
          report.say("error", `Could not finish replacing ${name}. The crop was not saved.`);
          RequestedEmoteProposals.rethrowRateLimit(outcome.cause);
          return;
        case "replaced":
          if (outcome.renameFailure === undefined)
            return RequestedEmoteProposals.completeReplacement(synced, report, proposal);
          synced.state.addRequestedEmote({
            sevenTvEmoteId: emote.id,
            requestedName: name,
            framing,
          });
          RequestedEmoteProposals.logFailure(synced, "rename_replacement", outcome.renameFailure);
          report.say(
            "error",
            `The crop was saved as ${outcome.emoji.name}, but restoring the name ${name} failed. Use Choose name on a full-frame preview to rename it.`,
          );
          RequestedEmoteProposals.rethrowRateLimit(outcome.renameFailure);
          return;
        default: {
          const unreachable: never = outcome;
          throw new Error(`Unhandled replacement outcome: ${JSON.stringify(unreachable)}`);
        }
      }
    }
    if (plan === "blocked" || !proposal.deleteFirst) {
      report.say(
        "error",
        "The slot availability changed. Open a new preview; no emoji was deleted.",
      );
      return;
    }
    const backup = await synced.downloadEmojiImage(emoji);
    if (!backup?.bytes.length || backup.bytes.length >= DiscordPort.EMOJI_MAX_BYTES) {
      report.say("error", `Could not back up an uploadable copy of ${name}. No emoji was deleted.`);
      return;
    }
    const previous = synced.state.findRequested(emote.id);
    try {
      await synced.removeManaged(original, report, "replaced");
    } finally {
      // Keep any previous request if neither upload succeeds. Never persist an unplaced crop.
      if (previous) synced.state.addRequestedEmote(previous);
    }
    // The deletion's save dropped the request; save it again before the uploads.
    await synced.save();
    try {
      await synced.place({ name, image, waitOutRateLimit: true }, identity, report);
    } catch (error) {
      // The name is only on the Server if the upload worked and saving it failed.
      if (synced.findEmojiByName(name)) throw error;
      RequestedEmoteProposals.logFailure(synced, "upload_crop", error);
      try {
        await synced.place({ name, image: backup, waitOutRateLimit: true }, original, report);
        report.say(
          "error",
          `Crop upload failed. Restored the original image of ${name} with a new Discord ID.`,
        );
      } catch (restoreError) {
        if (synced.findEmojiByName(name)) throw restoreError;
        RequestedEmoteProposals.logFailure(synced, "restore_original", restoreError);
        report.say(
          "error",
          `The original ${name} was deleted. Both the crop upload and the attempt to restore the original image failed.`,
        );
        RequestedEmoteProposals.rethrowRateLimit(restoreError);
      }
      RequestedEmoteProposals.rethrowRateLimit(error);
      return;
    }
    RequestedEmoteProposals.completeReplacement(synced, report, proposal);
  }

  /** Persist the crop request only once its emoji is placed, so a failed replacement never saves an unplaced crop. */
  private static completeReplacement(
    synced: SyncedServer,
    report: SyncReport,
    proposal: ReplaceProposal,
  ): void {
    synced.state.addRequestedEmote({
      sevenTvEmoteId: proposal.emote.id,
      requestedName: proposal.defaultName,
      framing: proposal.framing,
    });
    report.say("info", `Replaced ${proposal.defaultName} with the approved crop.`);
  }

  /** A rate limit must reach the caller so the write queue can wait; other failures are reported to the admin instead. */
  private static rethrowRateLimit(cause: unknown): void {
    if (cause instanceof RateLimitError) throw cause;
  }

  /**
   * What replacing `original` with `image` needs from its quota: `room` to upload first, `delete-first`
   * when the quota is full, or `blocked` when deleting it would not leave a usable slot.
   */
  private static async replacementPlan(
    synced: SyncedServer,
    original: ManagedEmote,
    image: EmojiImage,
  ): Promise<"room" | "delete-first" | "blocked"> {
    const quota = ServerQuotas.quotaOf(image.animated);
    const usage = await synced.usage(quota);
    if (usage.hasRoom()) return "room";
    return quota !== original.quota || usage.excess() > 0 ? "blocked" : "delete-first";
  }

  /** The Managed Emote must still be the Discord emoji the admin previewed; otherwise throw `error`. */
  private static requireSameEmoji(
    managed: ManagedEmote | undefined,
    expectedId: DiscordEmojiId,
    error: Error,
  ): ManagedEmote {
    if (!managed || managed.discordEmojiId !== expectedId) throw error;
    return managed;
  }

  private static copyImage(image: EmojiImage): EmojiImage {
    return { bytes: image.bytes.slice(), animated: image.animated };
  }

  private static copySheet(sheet: EmojiImage | undefined): EmojiImage | undefined {
    return sheet && RequestedEmoteProposals.copyImage(sheet);
  }

  private static requireName(emoji: DiscordEmoji, expected: string): void {
    if (emoji.name !== expected) throw EmoteAddNameConflictError.changed();
  }

  private static logFailure(synced: SyncedServer, operation: string, cause: unknown): void {
    logger.write(
      LogLevel.Warn,
      `emote_replace_failed server=${Logger.field(synced.id)} operation=${operation} ${Logger.failure(cause)}`,
    );
  }
}
