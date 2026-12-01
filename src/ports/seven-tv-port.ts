import type {
  EmojiImage,
  EmoteFraming,
  SevenTvEmote,
  SevenTvEmoteId,
  SevenTvEmoteSet,
  SevenTvSetId,
  SevenTvUser,
  SevenTvUserId,
  TrendingPeriod,
} from "../domain/index.ts";

/** Window travel on the longer axis of the visible source artwork. */
export interface SquareCropWindow {
  readonly axis: "horizontal" | "vertical";
  readonly offset: number;
  readonly maxOffset: number;
}

export type ImageResult =
  | { ok: true; image: EmojiImage; cropWindow?: SquareCropWindow }
  | { ok: false; reason: "too-large"; previewImage: EmojiImage; cropWindow?: SquareCropWindow }
  | { ok: false; reason: "unavailable" | "retryable" };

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
  public abstract downloadImage(id: SevenTvEmoteId, framing?: EmoteFraming): Promise<ImageResult>;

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

  /** Tell every subscriber about a change. */
  protected emit(change: SevenTvChange): void {
    for (const listener of [...this.listeners]) listener(change);
  }

  /** Hook: the first listener subscribed, so a real implementation can start watching. */
  protected onFirstListener(): void {}

  /** Hook: the last listener left, so a real implementation can stop watching. */
  protected onNoListeners(): void {}
}
