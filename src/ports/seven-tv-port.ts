import type {
  EmojiImage,
  EmoteFraming,
  SevenTvEmote,
  SevenTvEmoteId,
  SevenTvEmoteSet,
  SevenTvSetId,
  SevenTvUser,
  SevenTvUserId,
  SquareCropWindow,
  TrendingPeriod,
} from "../domain/index.ts";

/**
 * `cropSheet` shows every crop candidate: a GIF for an animated source, a PNG otherwise. It is present only when the caller asks for it,
 * the full frame is requested and the artwork is not square.
 */
export type ImageResult =
  | { ok: true; image: EmojiImage; cropWindow?: SquareCropWindow; cropSheet?: EmojiImage }
  | {
      ok: false;
      reason: "too-large";
      previewImage: EmojiImage;
      cropWindow?: SquareCropWindow;
      cropSheet?: EmojiImage;
    }
  | { ok: false; reason: "unavailable" | "retryable" };

export interface ImageOptions {
  /** Render the crop sheet. Only an admin preview shows it, so sync leaves this off to save the work. */
  readonly cropSheet?: boolean;
}

export type SevenTvChange =
  | { type: "set-changed"; setId: SevenTvSetId }
  | { type: "active-set-switched"; userId: SevenTvUserId };

export type SevenTvListener = (change: SevenTvChange) => void;

export abstract class SevenTvPort {
  private readonly listeners = new Set<SevenTvListener>();

  /** Throws InvalidLinkError. */
  public abstract resolveEmoteLink(link: string): Promise<SevenTvEmote>;
  public abstract findEmoteByExactName(name: string): Promise<SevenTvEmote | null>;
  /** Throws InvalidLinkError. */
  public abstract resolveUserLink(link: string): Promise<SevenTvUser>;
  public abstract getUser(id: SevenTvUserId): Promise<SevenTvUser | null>;
  public abstract getSet(id: SevenTvSetId): Promise<SevenTvEmoteSet | null>;
  public abstract getTrending(period: TrendingPeriod, limit: number): Promise<SevenTvEmote[]>;
  /**
   * Download the emote ready for Discord. The adapter runs the image pipeline,
   * so a result is either ready to upload or a failure. An oversized emote
   * includes a preview image that must not be used as a replacement upload.
   * A retryable failure is not a verdict on the image and may succeed in a later run.
   */
  public abstract downloadImage(
    id: SevenTvEmoteId,
    framing?: EmoteFraming,
    options?: ImageOptions,
  ): Promise<ImageResult>;

  /** Returns an unsubscribe function. */
  public subscribe(listener: SevenTvListener): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.onFirstListener();
    return () => {
      if (!this.listeners.delete(listener)) return;
      if (this.listeners.size === 0) this.onNoListeners();
    };
  }

  protected matchesExactName(candidate: string, query: string): boolean {
    return candidate.toLowerCase() === query.toLowerCase();
  }

  protected emit(change: SevenTvChange): void {
    for (const listener of [...this.listeners]) listener(change);
  }

  protected onFirstListener(): void {
    // Implementations without a live feed have nothing to start.
  }

  protected onNoListeners(): void {
    // Implementations without a live feed have nothing to stop.
  }
}
