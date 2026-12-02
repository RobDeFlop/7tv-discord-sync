import { EmoteAddCropUnavailableError, EmoteAddNameConflictError, EmoteNamer, ManagedEmote, ServerQuotas, type DiscordEmoji } from "../../domain/index.ts";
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
    let replacement: DiscordEmoji;
    if (used < limit) {
      // Keep the original name and ID intact until the crop upload succeeds.
      const stagingName = EmoteNamer.unique("crop_preview", synced.emojiNames()).name;
      replacement = await synced.createEmoji(stagingName, uploadImage);
      try {
        await synced.removeManaged(original, report, "replaced");
      } catch (error) {
        // Never retry deleting the original to clean up an incomplete replacement.
        try {
          await synced.deleteEmoji(replacement);
        } catch (cleanupError) {
          report.say("error", `Replacement did not finish. Check Discord for the extra emoji with ID ${replacement.id}.`);
          this.logFailure(synced, "cleanup_replacement", cleanupError);
          if (cleanupError instanceof RateLimitError) throw cleanupError;
        }
        this.logFailure(synced, "delete_original", error);
        report.say("error", `Could not finish replacing ${name}. The crop was not saved.`);
        if (error instanceof RateLimitError) throw error;
        return;
      }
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
        replacement = await synced.createEmoji(name, uploadImage);
      } catch (error) {
        this.logFailure(synced, "upload_crop", error);
        try {
          const restored = await synced.createEmoji(name, backup);
          synced.state.addManagedEmote(new ManagedEmote(restored.id, emote.id, original.tier, original.quota));
          report.change({ type: "created", name, animated: restored.animated, sevenTvEmoteId: emote.id, tier: original.tier });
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
    synced.state.addManagedEmote(new ManagedEmote(replacement.id, emote.id, "requested", quota));
    synced.state.addRequestedEmote({ sevenTvEmoteId: emote.id, requestedName: name, framing });
    synced.state.problemLedger.placed(emote.id);
    report.change({ type: "created", name, animated: replacement.animated, sevenTvEmoteId: emote.id, tier: "requested" });
    if (replacement.name !== name) {
      try {
        await synced.renameEmoji(replacement, name);
      } catch (error) {
        this.logFailure(synced, "rename_replacement", error);
        report.say("error", `The crop was saved as ${replacement.name}, but restoring the name ${name} failed. Use Choose name on a full-frame preview to rename it.`);
        if (error instanceof RateLimitError) throw error;
        return;
      }
    }
    report.say("info", `Replaced ${name} with the approved crop.`);
  }

  private logFailure(synced: SyncedServer, operation: string, cause: unknown): void {
    Logger.write(LogLevel.warn, `emote_replace_failed server=${Logger.field(synced.id)} operation=${operation} ${Logger.failure(cause)}`);
  }
}
