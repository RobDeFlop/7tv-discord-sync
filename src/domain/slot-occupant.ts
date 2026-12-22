import type { Quota } from "./quota.ts";
import type { ManagedTier } from "./tier.ts";
import type { DiscordEmojiId, ManagedEmoteSnapshot, SevenTvEmoteId } from "./types.ts";

/** A Slot the bot holds. Reserved Slots have no occupant object: the bot never modifies them. */
export abstract class SlotOccupant {
  protected constructor(
    public readonly discordEmojiId: DiscordEmojiId,
    public readonly quota: Quota,
  ) {}

  /** Precedence below Reserved Slots, highest first: Requested Emotes, Source Set, Trending Fill. */
  private static readonly RANK: Readonly<Record<ManagedTier, number>> = {
    requested: 1,
    source: 2,
    trending: 3,
  };

  public abstract get tier(): ManagedTier;

  /** Higher number = lower Precedence = displaced sooner. */
  public get rank(): number {
    return SlotOccupant.RANK[this.tier];
  }

  /** Displacement: only strictly lower Precedence loses its slot. */
  public canBeDisplacedBy(incoming: ManagedTier): boolean {
    return this.rank > SlotOccupant.RANK[incoming];
  }
}

/** A Discord emoji created by the bot, linked to a 7TV emote. */
export class ManagedEmote extends SlotOccupant {
  private currentTier: ManagedTier;

  public constructor(
    discordEmojiId: DiscordEmojiId,
    public readonly sevenTvEmoteId: SevenTvEmoteId,
    tier: ManagedTier,
    quota: Quota,
  ) {
    super(discordEmojiId, quota);
    this.currentTier = tier;
  }

  public static fromSnapshot(snapshot: ManagedEmoteSnapshot): ManagedEmote {
    return new ManagedEmote(
      snapshot.discordEmojiId,
      snapshot.sevenTvEmoteId,
      snapshot.tier,
      snapshot.quota,
    );
  }

  public get tier(): ManagedTier {
    return this.currentTier;
  }

  /** A change of reason for holding the slot (an explicit request, joining the Source Set). */
  public promoteTo(tier: ManagedTier): void {
    this.currentTier = tier;
  }

  public toSnapshot(): ManagedEmoteSnapshot {
    return {
      discordEmojiId: this.discordEmojiId,
      sevenTvEmoteId: this.sevenTvEmoteId,
      tier: this.currentTier,
      quota: this.quota,
    };
  }
}
