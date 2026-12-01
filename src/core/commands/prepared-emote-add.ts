import type { DiscordEmojiId, EmojiImage, EmoteFraming, SevenTvEmote } from "../../domain/index.ts";

export type PreparedEmoteAdd = PreparedEmoteUpload | PreparedEmotePromotion;

abstract class PreparedEmote {
  private readonly emoteSnapshot: SevenTvEmote;

  protected constructor(emote: SevenTvEmote, public readonly defaultName: string) {
    this.emoteSnapshot = { ...emote };
  }

  public get emote(): SevenTvEmote {
    return { ...this.emoteSnapshot };
  }
}

export class PreparedEmoteUpload extends PreparedEmote {
  private readonly imageSnapshot: EmojiImage;
  public readonly framing: EmoteFraming;

  public constructor(
    emote: SevenTvEmote,
    defaultName: string,
    image: EmojiImage,
    public readonly approvedDisplacement: DiscordEmojiId | null = null,
    public readonly defaultNameWasSuffixed = false,
    framing: EmoteFraming = "full-frame",
  ) {
    super(emote, defaultName);
    this.framing = typeof framing === "object" ? Object.freeze({ ...framing }) : framing;
    this.imageSnapshot = { animated: image.animated, bytes: new Uint8Array(image.bytes) };
  }

  public get uploadImage(): EmojiImage {
    const { animated, bytes } = this.imageSnapshot;
    return { animated, bytes: new Uint8Array(bytes) };
  }
}

/** Explicit approval applies only to this Discord ID and the deletion order shown. */
export class PreparedEmoteReplacement extends PreparedEmoteUpload {
  public constructor(emote: SevenTvEmote, name: string, image: EmojiImage, framing: EmoteFraming,
    public readonly originalId: DiscordEmojiId, public readonly deleteFirst: boolean) {
    super(emote, name, image, null, false, framing);
  }
}

export class PreparedEmotePromotion extends PreparedEmote {
  public constructor(emote: SevenTvEmote, defaultName: string, public readonly discordEmojiId: DiscordEmojiId) {
    super(emote, defaultName);
  }
}
