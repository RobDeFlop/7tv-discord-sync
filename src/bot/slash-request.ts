import type { APIEmbed } from "discord.js";
import type { EmojiImage, ServerId } from "../domain/index.ts";

export type EmoteFramingToggle = "square-crop" | "full-frame";
export type EmoteNudge = "nudge-left" | "nudge-right" | "nudge-up" | "nudge-down";

interface EmoteAddPreviewBase {
  emoteUrl: string;
  originalName: string;
  image: EmojiImage;
  framingToggle?: EmoteFramingToggle;
  nudges?: readonly EmoteNudge[];
}

/** What the admin sees: `ready` can be confirmed, `blocked` only shows why the image cannot be imported. */
export type EmoteAddPreview = EmoteAddPreviewBase &
  (
    | {
        kind: "ready";
        id: string;
        defaultName: string;
        replacementLabel?: string;
        slotNotice?: string;
      }
    | { kind: "blocked"; importError: string; id?: string }
  );

/** What a slash command answers with; renderers switch on `kind`. */
export type SlashReply =
  | { kind: "embed"; embed: APIEmbed }
  | { kind: "emote-add-preview"; preview: EmoteAddPreview };

/** One invocation of a slash command, as far as the bot's command handlers need to see it. */
export abstract class SlashRequest {
  /** Full command path, e.g. "emote add" or "sync". */
  public abstract get commandPath(): string;
  /** The Server it was used in, or null in a direct message. */
  public abstract get serverId(): ServerId | null;
  public abstract get isAdministrator(): boolean;
  public abstract get userId(): string;
  /** Epoch milliseconds at creation, not at the point work was queued. */
  public abstract get createdAt(): number;

  /** Untrusted option value; undefined if not provided. */
  public abstract option(name: string): unknown;

  public stringOption(name: string): string | null {
    const value = this.option(name);
    return typeof value === "string" ? value : null;
  }

  /** Acknowledge now; the command will supply its reply later. Replies are always ephemeral. */
  public abstract defer(): Promise<void>;
  public abstract reply(reply: SlashReply): Promise<void>;
  /** Edit the original ephemeral acknowledgement, never send a follow-up. */
  public abstract editOriginal(embed: APIEmbed): Promise<void>;
}
