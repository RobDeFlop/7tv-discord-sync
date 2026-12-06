import type { SyncObserver } from "../../core/index.ts";
import type { ServerId } from "../../domain/index.ts";
import { BackgroundSyncCommand } from "../background-sync-command.ts";
import type { SlashOption } from "../slash-command.ts";
import type { SlashRequest } from "../slash-request.ts";

/** /source link <link> */
export class SourceLinkSlashCommand extends BackgroundSyncCommand {
  public readonly path = "source link";
  public readonly description = "Mirror a 7TV user's active emote set to this Server";
  public override readonly options: ReadonlyArray<SlashOption> = [
    { name: "link", description: "7TV user link", type: "string", required: true },
  ];

  protected override validate(request: SlashRequest): void {
    this.requiredString(request, "link");
  }

  protected override async schedule(
    server: ServerId,
    request: SlashRequest,
    observer: SyncObserver,
  ): Promise<void> {
    await this.core.linkSourceSet(server, this.requiredString(request, "link"), observer);
  }
}
