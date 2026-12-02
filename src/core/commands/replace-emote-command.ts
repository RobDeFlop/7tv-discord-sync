import { EmoteAddCropUnavailableError, EmoteAddNameConflictError, EmoteNamer, ServerQuotas } from "../../domain/index.ts";
import { Logger, LogLevel } from "../../logger.ts";
import { DiscordPort, RateLimitError } from "../../ports/index.ts";
import type { SyncedServer } from "../synced-server.ts";
import type { SyncReport } from "../sync-report.ts";
import { Command } from "./command.ts";
import type { PreparedEmoteReplacement } from "./prepared-emote-add.ts";

/** Replace only the explicitly approved Managed Emote, under its Server lock. */
export class ReplaceEmoteCommand extends Command {
  public constructor(private readonly crop: PreparedEmoteReplacement) { super(); }

  public override async execute(synced: SyncedServer, report: SyncReport): Promise<void> {
    const { originalId, defaultName: name, emote, framing, uploadImage } = this.crop;
    const original = synced.state.findManaged(emote.id);
    if (!original || original.discordEmojiId !== originalId) throw new EmoteAddCropUnavailableError();
    const emoji = synced.emojiOf(original);
    if (emoji.name !== name) throw EmoteAddNameConflictError.changed();
    if (EmoteNamer.unique(name, synced.emojiNamesExcept(originalId)).suffixed) throw EmoteAddNameConflictError.taken(name);
    const quota = ServerQuotas.quotaOf(uploadImage.animated);
    const used = synced.usedIn(quota);
    const limit = (await synced.quotas()).limit();
    const identity = { sevenTvEmoteId: emote.id, tier: "requested", quota } as const;
    if (used < limit) {
      // Keep the original name and ID intact until the crop upload succeeds.
      const stagingName = EmoteNamer.unique("crop_preview", synced.emojiNames()).name;
      const outcome = await synced.replaceManaged(original, uploadImage, identity, name, stagingName, report);
      if (outcome.kind !== "replaced") {
        if (outcome.kind === "kept-original-with-orphan") {
          report.say("error", `Replacement did not finish. Delete the extra emoji ${outcome.orphan.name} (ID ${outcome.orphan.id}) on Discord by hand.`);
          this.logFailure(synced, "cleanup_replacement", outcome.cleanupCause);
          if (outcome.cleanupCause instanceof RateLimitError) throw outcome.cleanupCause;
        }
        this.logFailure(synced, "delete_original", outcome.cause);
        report.say("error", `Could not finish replacing ${name}. The crop was not saved.`);
        if (outcome.cause instanceof RateLimitError) throw outcome.cause;
        return;
      }
      synced.state.addRequestedEmote({ sevenTvEmoteId: emote.id, requestedName: name, framing });
      if (outcome.renameFailure !== undefined) {
        this.logFailure(synced, "rename_replacement", outcome.renameFailure);
        report.say("error", `The crop was saved as ${outcome.emoji.name}, but restoring the name ${name} failed. Use Choose name on a full-frame preview to rename it.`);
        if (outcome.renameFailure instanceof RateLimitError) throw outcome.renameFailure;
        return;
      }
      report.say("info", `Replaced ${name} with the approved crop.`);
      return;
    } else {
      if (!this.crop.deleteFirst || used !== limit || quota !== original.quota) {
        report.say("error", "The slot availability changed. Open a new preview; no emoji was deleted.");
        return;
      }
      const backup = await synced.downloadEmojiImage(emoji);
      if (!backup || !backup.bytes.length || backup.bytes.length >= DiscordPort.EMOJI_MAX_BYTES) {
        report.say("error", `Could not back up an uploadable copy of ${name}. No emoji was deleted.`);
        return;
      }
      const previous = synced.state.findRequested(emote.id);
      await synced.removeManaged(original, report, "replaced");
      // Keep any previous request if neither upload succeeds. Never persist an unplaced crop.
      if (previous) synced.state.addRequestedEmote(previous);
      try {
        await synced.place(name, uploadImage, identity, report);
      } catch (error) {
        this.logFailure(synced, "upload_crop", error);
        try {
          await synced.place(name, backup, original, report);
          report.say("error", `Crop upload failed. Restored the original image of ${name} with a new Discord ID.`);
        } catch (restoreError) {
          this.logFailure(synced, "restore_original", restoreError);
          report.say("error", `The original ${name} was deleted. Both the crop upload and the attempt to restore the original image failed.`);
          if (restoreError instanceof RateLimitError) throw restoreError;
        }
        if (error instanceof RateLimitError) throw error;
        return;
      }
    }
    synced.state.addRequestedEmote({ sevenTvEmoteId: emote.id, requestedName: name, framing });
    report.say("info", `Replaced ${name} with the approved crop.`);
  }

  private logFailure(synced: SyncedServer, operation: string, cause: unknown): void {
    Logger.write(LogLevel.warn, `emote_replace_failed server=${Logger.field(synced.id)} operation=${operation} ${Logger.failure(cause)}`);
  }
}
