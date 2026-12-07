import type { EmoteFraming } from "./types.ts";

/**
 * Where a square window sits on the longer axis of the visible artwork. The offset is measured in
 * source pixels and always stays inside the travel, so callers never see an out-of-range window.
 */
export class SquareCropWindow {
  /** The sheet offers the two edges and three evenly spaced positions between them. */
  public static readonly CANDIDATE_COUNT = 5;

  public readonly offset: number;

  /**
   * `maxOffset` must be a positive integer (a square has no window); anything else throws.
   * A non-finite offset centers the window and an out-of-range one is clamped into the travel.
   */
  public constructor(
    public readonly axis: "horizontal" | "vertical",
    public readonly maxOffset: number,
    offset: number,
  ) {
    if (!Number.isInteger(maxOffset) || maxOffset <= 0)
      throw new Error(`Crop travel must be a positive integer, got ${maxOffset}`);
    this.offset = Math.max(
      0,
      Math.min(maxOffset, Math.floor(Number.isFinite(offset) ? offset : maxOffset / 2)),
    );
  }

  /**
   * The window over visible artwork of this size, or undefined when it is square and nothing can be cropped.
   * A saved offset is clamped to the current artwork; any other framing centers the window.
   */
  public static over(
    width: number,
    height: number,
    framing: EmoteFraming,
  ): SquareCropWindow | undefined {
    const maxOffset = Math.abs(width - height);
    if (maxOffset === 0) return undefined;
    const offset = typeof framing === "object" ? framing.offset : Number.NaN;
    return new SquareCropWindow(width > height ? "horizontal" : "vertical", maxOffset, offset);
  }

  public get framing(): EmoteFraming {
    return { offset: this.offset };
  }

  /**
   * Windows at 0, 25, 50, 75 and 100% of the travel, first edge to last. Positions that round to the
   * same offset on a short travel appear once, so the result is never longer than the travel allows.
   */
  public candidates(): readonly SquareCropWindow[] {
    const last = SquareCropWindow.CANDIDATE_COUNT - 1;
    const offsets = new Set<number>();
    for (let step = 0; step <= last; step++)
      offsets.add(Math.round((this.maxOffset * step) / last));
    return [...offsets].map((offset) => new SquareCropWindow(this.axis, this.maxOffset, offset));
  }
}
