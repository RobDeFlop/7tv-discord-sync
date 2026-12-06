import { UnlinkSourceSetCommand } from "../../core/index.ts";
import type { ServerId } from "../../domain/index.ts";
import { SlashCommand, SlashOptionError, type SlashOption } from "../slash-command.ts";
import type { SlashReply, SlashRequest } from "../slash-request.ts";

/** /source unlink <delete|keep> */
export class SourceUnlinkSlashCommand extends SlashCommand {
  public readonly path = "source unlink";
  public readonly description = "Stop mirroring the linked 7TV user";
  public override readonly options: ReadonlyArray<SlashOption> = [
    {
      name: "emotes",
      description: "Delete the mirrored emotes, or keep them as Reserved Slots?",
      type: "string",
      required: true,
      choices: ["delete", "keep"],
    },
  ];

  protected async run(server: ServerId, request: SlashRequest): Promise<SlashReply> {
    const emotes = request.option("emotes");
    if (emotes !== "delete" && emotes !== "keep")
      throw new SlashOptionError("Choose whether to delete or keep the Source Set's emotes.");
    return this.apply(server, new UnlinkSourceSetCommand(emotes === "keep"));
  }
}
