import type { EmojiImage } from "../domain/index.ts";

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
