import type { EmoteFraming } from "./types.ts";

export type CropNudge = "left" | "right" | "up" | "down";

/**
 * Where a square window sits on the longer axis of the visible artwork. The offset is measured in
 * source pixels and is always inside the travel; this class is the only place that clamps it.
 */
export class SquareCropWindow {
  /** Each nudge moves a quarter of the travel, rounded up, so the edges are reachable in four steps. */
  private static readonly STEPS = 4;

  public readonly offset: number;

  /** A non-finite or out-of-range offset is clamped into the travel. */
  public constructor(
    public readonly axis: "horizontal" | "vertical",
    public readonly maxOffset: number,
    offset: number,
  ) {
    this.offset = Math.max(0, Math.min(maxOffset, Math.floor(offset)));
  }

  /**
   * The window over visible artwork of this size, or undefined when it is square and nothing can be cropped.
   * A saved offset is clamped to the current artwork; any other framing centers the window.
   */
  public static over(width: number, height: number, framing: EmoteFraming): SquareCropWindow | undefined {
    const maxOffset = Math.abs(width - height);
    if (maxOffset === 0) return undefined;
    const offset = typeof framing === "object" && Number.isFinite(framing.offset) ? framing.offset : maxOffset / 2;
    return new SquareCropWindow(width > height ? "horizontal" : "vertical", maxOffset, offset);
  }

  /** The framing that recreates this window. */
  public get framing(): EmoteFraming {
    return { offset: this.offset };
  }

  /** The directions the window can still move, in the order the controls are shown. */
  public get nudges(): readonly CropNudge[] {
    const [before, after]: readonly CropNudge[] = this.axis === "horizontal" ? ["left", "right"] : ["up", "down"];
    const available: CropNudge[] = [];
    if (this.offset > 0 && before) available.push(before);
    if (this.offset < this.maxOffset && after) available.push(after);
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
