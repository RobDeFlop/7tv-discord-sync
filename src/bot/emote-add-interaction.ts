import type { APIEmbed } from "discord.js";
import type { EmojiImage, ServerId } from "../domain/index.ts";

export type EmoteFramingToggle = "square-crop" | "full-frame";
export type EmoteNudge = "nudge-left" | "nudge-right" | "nudge-up" | "nudge-down";

export type EmoteAddPreview = {
  emoteUrl: string;
  originalName: string;
  image: EmojiImage;
  replacementLabel?: string;
  framingToggle?: EmoteFramingToggle;
  nudges?: readonly EmoteNudge[];
} & (
  | { id: string; defaultName: string; slotNotice?: string; importError?: never }
  | { importError: string; id?: string; defaultName?: never; slotNotice?: never }
);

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
  public abstract updatePreview(reply: EmoteAddPreview | APIEmbed): Promise<void>;
  public abstract defer(): Promise<void>;
  public abstract reply(embed: APIEmbed): Promise<void>;
}
