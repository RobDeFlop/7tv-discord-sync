import type { ConfirmableEmoteProposal, SyncCore } from "../core/index.ts";
import type { ServerId, SevenTvEmoteId, SyncResult } from "../domain/index.ts";

/** Prepare a Requested Emote by id, failing the test when 7TV cannot produce an importable preview. */
export async function prepareRequestedEmote(
  core: SyncCore,
  server: ServerId,
  id: SevenTvEmoteId,
): Promise<ConfirmableEmoteProposal> {
  const proposal = await core.prepareEmoteAdd(server, `https://7tv.app/emotes/${id}`);
  if (proposal.kind === "refused" || proposal.kind === "not-importable")
    throw new Error(`Expected an importable preview for ${id}`);
  return proposal;
}

/** Request an emote by id through the public prepare and confirm entry points. */
export async function addRequestedEmote(
  core: SyncCore,
  server: ServerId,
  id: SevenTvEmoteId,
  name?: string,
): Promise<SyncResult> {
  return core.addEmote(server, await prepareRequestedEmote(core, server, id), name);
}
