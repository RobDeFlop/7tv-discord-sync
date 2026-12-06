import type {
  RequestedEmoteProposals,
  ConfirmableEmoteProposal,
} from "../requested-emote-proposal.ts";
import type { SyncReport } from "../sync-report.ts";
import type { SyncedServer } from "../synced-server.ts";
import { Command } from "./command.ts";

/** Confirm a prepared Requested Emote proposal against live Discord state. */
export class AddEmoteCommand extends Command {
  public constructor(
    private readonly proposal: ConfirmableEmoteProposal,
    private readonly name: string | undefined,
    private readonly proposals: RequestedEmoteProposals,
  ) {
    super();
  }

  public override execute(synced: SyncedServer, report: SyncReport): Promise<void> {
    return this.proposals.confirm(synced, report, this.proposal, this.name);
  }
}
