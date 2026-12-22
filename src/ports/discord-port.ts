import {
  ServerQuotas,
  type DiscordEmoji,
  type EmojiImage,
  type ServerId,
  type WriteQueueProgress,
} from "../domain/index.ts";

/** A write hit Discord's rate limit. */
export class RateLimitError extends Error {
  public constructor(
    public readonly retryAfterMs: number,
    options?: ErrorOptions,
  ) {
    super(`Rate limited, retry after ${retryAfterMs}ms`, options);
  }
}

export interface EmojiUpload {
  readonly name: string;
  readonly image: EmojiImage;
  /** Only for a Crop or its backup after deleting the original. */
  readonly waitOutRateLimit?: boolean;
}

export abstract class DiscordPort {
  /** Discord rejects emoji uploads of 256 KB or more. */
  public static readonly EMOJI_MAX_KB = 256;
  private static readonly BYTES_PER_KB = 1024;
  public static readonly EMOJI_MAX_BYTES = DiscordPort.EMOJI_MAX_KB * DiscordPort.BYTES_PER_KB;

  /** From 0 to 3. */
  public abstract getBoostLevel(server: ServerId): Promise<number>;
  public abstract hasManageExpressions(server: ServerId): Promise<boolean>;
  public abstract listEmojis(server: ServerId): Promise<DiscordEmoji[]>;
  /** Read the existing Discord image for a preview, or return null if unavailable. */
  public abstract downloadEmojiImage(
    server: ServerId,
    emoji: DiscordEmoji,
  ): Promise<EmojiImage | null>;
  /**
   * Throws EmojiRejectedError for a refused image or name. Automatic syncs retry a rejected
   * Source Set upload only in a free slot. Limits over 10 seconds throw RateLimitError so
   * sync can resume later without replaying direct commands. Delete-first Crop uploads and
   * restores can wait longer, still subject to the queue's attempt limit (five by default).
   */
  public abstract createEmoji(server: ServerId, emoji: EmojiUpload): Promise<DiscordEmoji>;
  public abstract renameEmoji(server: ServerId, emojiId: string, name: string): Promise<void>;
  public abstract deleteEmoji(server: ServerId, emojiId: string): Promise<void>;

  /** Writes still waiting for a Server; implementations with a write queue override this. */
  public queueProgress(_server: ServerId): WriteQueueProgress {
    return { pending: 0, retryingAt: null };
  }

  /** Slot limits at the Server's boost level; the same table for every implementation. */
  public async getQuotas(server: ServerId): Promise<ServerQuotas> {
    return new ServerQuotas(await this.getBoostLevel(server));
  }
}
