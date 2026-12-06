import type { APIEmbed, APIEmbedField } from "discord.js";
import type { FeedbackMessage } from "../domain/index.ts";
import { MS_PER_SECOND } from "../time.ts";

/** How an embed reads at a glance; it picks the side colour and the default title icon. */
export type EmbedTone = "success" | "warning" | "error" | "info" | "neutral";

export interface EmbedCard {
  tone: EmbedTone;
  title: string;
  /** Replaces the tone's default icon; an empty string shows none. */
  icon?: string;
  description?: string;
  fields?: ReadonlyArray<APIEmbedField>;
  url?: string;
  image?: APIEmbed["image"];
}

/** The visual language every bot embed shares, so private replies and log posts read as one product. */
export const EMBED_MAX_TOTAL = 6000;
export const EMBED_MAX_DESCRIPTION = 4096;
export const EMBED_MAX_FIELD_VALUE = 1024;
const MAX_TITLE = 256;
const FOOTER = "7TV Discord Sync";
const BAR_WIDTH = 10;
const COLORS: Record<EmbedTone, number> = {
  success: 0x3ba55d,
  warning: 0xf0b232,
  error: 0xed4245,
  info: 0x29b6f6,
  neutral: 0x80848e,
};
const ICONS: Record<EmbedTone, string> = {
  success: "✅",
  warning: "⚠️",
  error: "❌",
  info: "ℹ️",
  neutral: "",
};
const LEVEL_ICONS: Record<FeedbackMessage["level"], string> = {
  info: "",
  warning: "⚠️",
  error: "❌",
};

export function embedCard({
  tone,
  title,
  icon,
  description,
  fields,
  url,
  image,
}: EmbedCard): APIEmbed {
  const prefix = icon ?? ICONS[tone];
  return {
    color: COLORS[tone],
    title: clipText(prefix ? `${prefix} ${title}` : title, MAX_TITLE),
    ...(url ? { url } : {}),
    ...(description ? { description } : {}),
    ...(fields?.length ? { fields: [...fields] } : {}),
    ...(image ? { image } : {}),
    footer: { text: FOOTER },
  };
}

/** Room for the icon a card adds to its title. */
const TITLE_ICON_MARGIN = 8;

/** Characters a card spends outside its description, for fitting the description into Discord's total limit. */
export function embedOverhead(title: string, fields: ReadonlyArray<APIEmbedField>): number {
  const fieldText = fields.reduce(
    (total, { name, value }) => total + name.length + value.length,
    0,
  );
  return title.length + TITLE_ICON_MARGIN + fieldText + FOOTER.length;
}

/** The most severe level present decides the tone; info alone reads as success. */
export function embedTone(feedback: ReadonlyArray<FeedbackMessage>): EmbedTone {
  if (feedback.some(({ level }) => level === "error")) return "error";
  if (feedback.some(({ level }) => level === "warning")) return "warning";
  return "success";
}

export function feedbackLine({ level, text }: FeedbackMessage): string {
  const icon = LEVEL_ICONS[level];
  return icon ? `${icon} ${text}` : text;
}

/** Join whole lines within `max`, cutting an oversized first line and counting what was left out. */
export function joinLines(lines: ReadonlyArray<string>, max: number, separator = "\n"): string {
  const whole = lines.join(separator);
  if (whole.length <= max) return whole;
  let text = "";
  for (const [index, line] of lines.entries()) {
    const left = lines.length - index - 1;
    const more = left > 0 ? `${separator}…and ${left} more` : "";
    const next = text ? `${text}${separator}${line}` : line;
    if (next.length + more.length <= max) {
      text = next;
      continue;
    }
    // The previous line was kept only if this same count still fit after it.
    if (text) return `${text}${separator}…and ${lines.length - index} more`;
    return clipText(line, max - more.length) + more;
  }
  return text;
}

export function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).toWellFormed()}…`;
}

/** A fixed-width usage meter, e.g. `▰▰▰▱▱▱▱▱▱▱`. */
export function usageBar(used: number, total: number): string {
  const width = BAR_WIDTH;
  // Any use fills at least one segment, so a nearly empty quota never reads as unused.
  const filled =
    used > 0 && total > 0 ? Math.min(width, Math.max(1, Math.round((used / total) * width))) : 0;
  return `${"▰".repeat(filled)}${"▱".repeat(width - filled)}`;
}

export function relativeTime(epochMs: number): string {
  return `<t:${Math.floor(epochMs / MS_PER_SECOND)}:R>`;
}
