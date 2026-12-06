import type { EmoteFraming } from "./types.ts";

export type CropNudge = "left" | "right" | "up" | "down";

/**
 * Where a square window sits on the longer axis of the visible artwork. The offset is measured in
 * source pixels and always stays inside the travel, so callers never see an out-of-range window.
 */
export class SquareCropWindow {
  /** Each nudge moves a quarter of the travel, rounded up, so the edges are reachable in four steps. */
  private static readonly STEPS = 4;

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

  /** The framing that recreates this window. */
  public get framing(): EmoteFraming {
    return { offset: this.offset };
  }

  /** The directions the window can still move, in the order the controls are shown. */
  public get nudges(): readonly CropNudge[] {
    const [before, after]: readonly [CropNudge, CropNudge] =
      this.axis === "horizontal" ? ["left", "right"] : ["up", "down"];
    const available: CropNudge[] = [];
    if (this.offset > 0) available.push(before);
    if (this.offset < this.maxOffset) available.push(after);
    return available;
  }

  /** The window after one step, or undefined when it cannot move that way. */
  public nudge(direction: CropNudge): SquareCropWindow | undefined {
    if (!this.nudges.includes(direction)) return undefined;
    const step = Math.ceil(this.maxOffset / SquareCropWindow.STEPS);
    const forward = direction === "right" || direction === "down";
    return new SquareCropWindow(this.axis, this.maxOffset, this.offset + (forward ? step : -step));
  }
}
