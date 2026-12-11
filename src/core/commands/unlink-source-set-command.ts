import type { SyncReport } from "../sync-report.ts";
import type { SyncedServer } from "../synced-server.ts";
import { Command } from "./command.ts";

/** Unlink the 7TV user, either deleting the Source Set's emotes or keeping them as Reserved Slots. */
export class UnlinkSourceSetCommand extends Command {
  private syncFinishesDeletion = false;

  public constructor(private readonly keepAsReserved: boolean) {
    super();
  }

  public override get interruptedAdvice(): string {
    return this.syncFinishesDeletion
      ? "The 7TV user is unlinked and the sync deletes the remaining emotes. You do not need to retry."
      : super.interruptedAdvice;
  }

  public override async execute(synced: SyncedServer, report: SyncReport): Promise<void> {
    const { state } = synced;
    if (!state.linkedUserId) {
      report.say("error", "No 7TV user is linked to this Server.");
      return;
    }

    const sourced = state.managedOfTier("source");
    state.unlinkSource(this.keepAsReserved);
    if (this.keepAsReserved) {
      for (const managed of sourced)
        report.change({ type: "reserved", name: synced.emojiOf(managed).name });
    } else {
      // Saved first: a sync must finish an interrupted deletion, not mirror the set again.
      await synced.save();
      this.syncFinishesDeletion = true;
      for (const managed of sourced) await synced.removeManaged(managed, report, "unlinked");
    }
    report.say(
      "info",
      this.keepAsReserved
        ? `Unlinked. ${sourced.length} emotes were kept as Reserved Slots.`
        : `Unlinked. ${sourced.length} emotes were deleted.`,
    );
  }
}
