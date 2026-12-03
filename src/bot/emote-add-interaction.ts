import type { APIEmbed } from "discord.js";
import type { ServerId } from "../domain/index.ts";
import type { EmoteFramingToggle, EmoteNudge } from "./emote-add-previews.ts";
import type { SlashReply } from "./slash-request.ts";

export type EmoteAddButtonKind = "replace" | "add" | "name" | "cancel" | EmoteFramingToggle | EmoteNudge;

export type EmoteAddAction = { kind: EmoteAddButtonKind } | { kind: "submit"; name: string };

/** One follow-up action on a private /emote add preview. */
export abstract class EmoteAddInteraction {
  public abstract get previewId(): string;
  public abstract get serverId(): ServerId | null;
  public abstract get userId(): string;
  public abstract get isAdministrator(): boolean;
  public abstract get action(): EmoteAddAction;
  public abstract showNameForm(originalName: string): Promise<void>;
  public abstract showPreviewUpdating(): Promise<void>;
  public abstract updatePreview(reply: SlashReply): Promise<void>;
  public abstract defer(): Promise<void>;
  public abstract reply(embed: APIEmbed): Promise<void>;
}
