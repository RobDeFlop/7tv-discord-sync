import type { ManagedEmote } from "./slot-occupant.ts";
import type { Problem, SevenTvEmoteId } from "./types.ts";

/** Observations from one Server operation, backed by the previous snapshot's problems. */
export class ProblemLedger {
  private entries: Problem[];
  private readonly observed = new Set<Problem>();
  private readonly sourcePending = new Map<SevenTvEmoteId, Problem>();
  private sourceReviewed = false;

  public constructor(previous: readonly Problem[]) {
    this.entries = previous.map((problem) => ({ ...problem }));
  }

  public snapshot(): Problem[] {
    return this.entries.map((problem) => ({ ...problem }));
  }

  /** Record what was seen, returning true only when it warrants new feedback. */
  public observe(problem: Problem): boolean {
    const existing = this.entries.find((entry) => ProblemLedger.sameSubject(entry, problem));
    if (existing?.message === problem.message && existing.retryable === problem.retryable) {
      if (problem.fromSourceSet) existing.fromSourceSet = true;
      this.observed.add(existing);
    } else {
      const entry = { ...problem };
      if (existing && !problem.fromSourceSet) {
        if (existing.fromSourceSet === undefined) delete entry.fromSourceSet;
        else entry.fromSourceSet = existing.fromSourceSet;
      }
      this.entries = this.entries.filter((item) => !ProblemLedger.sameSubject(item, problem));
      if (existing) this.observed.delete(existing);
      this.entries.push(entry);
      this.observed.add(entry);
    }
    return (
      existing === undefined ||
      (problem.kind === "renamed-with-suffix" && existing.message !== problem.message)
    );
  }

  /** Stage a Source Set observation so an interrupted review does not consume its first warning. */
  public observeSourcePending(emoteId: SevenTvEmoteId, message: string): boolean {
    const problem: Problem = { kind: "pending", sevenTvEmoteId: emoteId, message };
    const fresh =
      !this.sourcePending.has(emoteId) &&
      !this.entries.some((entry) => ProblemLedger.sameSubject(entry, problem));
    this.sourcePending.set(emoteId, problem);
    return fresh;
  }

  /** Trending Fill does not redownload an image still listed with a known failure. */
  public observeKnownImageFailure(emoteId: SevenTvEmoteId): boolean {
    const known = this.entries.filter(
      (entry) =>
        entry.sevenTvEmoteId === emoteId && !entry.retryable && ProblemLedger.isImageFailure(entry),
    );
    for (const entry of known) this.observed.add(entry);
    return known.length > 0;
  }

  /** A known rejected upload must not cost another Managed Emote its Slot. */
  public observeKnownRejection(emoteId: SevenTvEmoteId): boolean {
    const known = this.entries.find(
      (entry) => entry.kind === "rejected" && entry.sevenTvEmoteId === emoteId,
    );
    if (known) this.observed.add(known);
    return known !== undefined;
  }

  /** A successful placement supersedes stale failures and pending entries for that emote. */
  public placed(emoteId: SevenTvEmoteId): void {
    this.sourcePending.delete(emoteId);
    this.forget(
      (entry) => entry.sevenTvEmoteId === emoteId && entry.kind !== "renamed-with-suffix",
    );
  }

  /** A successful rename without a suffix supersedes any previous collision notice. */
  public renamedWithoutSuffix(emoteId: SevenTvEmoteId): void {
    this.forget(
      (entry) => entry.sevenTvEmoteId === emoteId && entry.kind === "renamed-with-suffix",
    );
  }

  /** Commit the pending observations only after the Source Set can report them to the admin. */
  public closeSourceSet(): void {
    this.forget(
      (entry) =>
        entry.kind === "pending" &&
        entry.sevenTvEmoteId !== undefined &&
        this.sourcePending.has(entry.sevenTvEmoteId),
    );
    for (const problem of this.sourcePending.values()) this.observe(problem);
    this.sourcePending.clear();
    // Only Source Set observations are known before Trending Fill runs.
    for (const entry of this.entries) {
      if (entry.kind !== "pending" && entry.kind !== "renamed-with-suffix")
        entry.fromSourceSet = this.observed.has(entry);
    }
    this.sourceReviewed = true;
  }

  public sourceUnlinked(): void {
    this.forget((entry) => entry.kind === "pending");
  }

  /** Prune only after both tiers had a chance to recover displaced emotes. */
  public closeReconcile(managed: readonly ManagedEmote[]): void {
    const live = new Set(managed.map((emote) => emote.sevenTvEmoteId));
    this.entries = this.entries.filter((entry) => {
      if (entry.kind === "pending") return !this.sourceReviewed || this.observed.has(entry);
      if (entry.kind === "renamed-with-suffix")
        return entry.sevenTvEmoteId !== undefined && live.has(entry.sevenTvEmoteId);
      return this.observed.has(entry) || (!this.sourceReviewed && (entry.fromSourceSet ?? true));
    });
    this.observed.clear();
    this.sourceReviewed = false;
  }

  private forget(predicate: (entry: Problem) => boolean): void {
    this.entries = this.entries.filter((entry) => {
      if (!predicate(entry)) return true;
      this.observed.delete(entry);
      return false;
    });
  }

  private static isImageFailure(entry: Problem): boolean {
    return entry.kind === "skipped" || entry.kind === "too-large";
  }

  private static sameSubject(a: Problem, b: Problem): boolean {
    return (
      a.kind === b.kind &&
      a.sevenTvEmoteId === b.sevenTvEmoteId &&
      (a.sevenTvEmoteId !== undefined || a.message === b.message)
    );
  }
}
