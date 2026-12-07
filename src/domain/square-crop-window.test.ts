import { describe, expect, test } from "bun:test";
import { SquareCropWindow } from "./square-crop-window.ts";

describe("SquareCropWindow.over", () => {
  test("a square has nothing to crop", () => {
    expect(SquareCropWindow.over(5, 5, "square-crop")).toBeUndefined();
  });

  test.each([
    { width: 12, height: 8, axis: "horizontal", maxOffset: 4 },
    { width: 8, height: 12, axis: "vertical", maxOffset: 4 },
    { width: 9, height: 4, axis: "horizontal", maxOffset: 5 },
  ] as const)(
    "a $width x $height canvas travels $maxOffset on the $axis axis",
    ({ width, height, axis, maxOffset }) => {
      const window = SquareCropWindow.over(width, height, "square-crop");
      expect(window).toMatchObject({ axis, maxOffset });
    },
  );

  test.each([
    { framing: "square-crop", offset: 2 },
    { framing: "full-frame", offset: 2 },
    { framing: "square-crop", offset: 2, width: 9, height: 4 },
    { framing: { offset: 3 }, offset: 3 },
    { framing: { offset: 3.9 }, offset: 3 },
    { framing: { offset: -100 }, offset: 0 },
    { framing: { offset: 100 }, offset: 4 },
    { framing: { offset: Number.NaN }, offset: 2 },
    { framing: { offset: Number.POSITIVE_INFINITY }, offset: 2 },
    { framing: { offset: Number.NEGATIVE_INFINITY }, offset: 2 },
  ] as const)("framing $framing gives offset $offset", ({ framing, offset, ...size }) => {
    const { width, height } = { width: 8, height: 4, ...size };
    expect(SquareCropWindow.over(width, height, framing)?.offset).toBe(offset);
  });
});

describe("SquareCropWindow", () => {
  test("clamps the offset into the travel", () => {
    expect(new SquareCropWindow("horizontal", 4, -1).offset).toBe(0);
    expect(new SquareCropWindow("horizontal", 4, 9).offset).toBe(4);
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "centers a window given the non-finite offset %p",
    (offset) => {
      expect(new SquareCropWindow("horizontal", 4, offset).offset).toBe(2);
    },
  );

  test.each([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects the travel %p",
    (maxOffset) => {
      expect(() => new SquareCropWindow("horizontal", maxOffset, 0)).toThrow("positive integer");
    },
  );

  test("the framing to save is the clamped offset", () => {
    expect(new SquareCropWindow("vertical", 4, 9).framing).toEqual({ offset: 4 });
  });

  test.each<{ maxOffset: number; offsets: number[] }>([
    { maxOffset: 1, offsets: [0, 1] },
    { maxOffset: 2, offsets: [0, 1, 2] },
    { maxOffset: 3, offsets: [0, 1, 2, 3] },
    { maxOffset: 4, offsets: [0, 1, 2, 3, 4] },
    { maxOffset: 101, offsets: [0, 25, 51, 76, 101] },
  ])("travel $maxOffset has the candidate offsets $offsets", ({ maxOffset, offsets }) => {
    const candidates = new SquareCropWindow("horizontal", maxOffset, 0).candidates();
    expect(candidates.map((candidate) => candidate.offset)).toEqual(offsets);
  });

  test.each(["horizontal", "vertical"] as const)(
    "%s candidates keep the axis and travel, and ignore the current offset",
    (axis) => {
      const candidates = new SquareCropWindow(axis, 8, 5).candidates();
      expect(candidates).toHaveLength(SquareCropWindow.CANDIDATE_COUNT);
      for (const candidate of candidates) expect(candidate).toMatchObject({ axis, maxOffset: 8 });
      expect(candidates.map((candidate) => candidate.framing)).toEqual(
        [0, 2, 4, 6, 8].map((offset) => ({ offset })),
      );
    },
  );
});
