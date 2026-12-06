import { describe, expect, test } from "bun:test";
import { SquareCropWindow, type CropNudge } from "./square-crop-window.ts";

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

  test.each([
    { axis: "horizontal", offset: 0, expected: ["right"] },
    { axis: "horizontal", offset: 2, expected: ["left", "right"] },
    { axis: "horizontal", offset: 4, expected: ["left"] },
    { axis: "vertical", offset: 0, expected: ["down"] },
    { axis: "vertical", offset: 2, expected: ["up", "down"] },
    { axis: "vertical", offset: 4, expected: ["up"] },
  ] as const)(
    "a $axis window at $offset of 4 can nudge $expected",
    ({ axis, offset, expected }) => {
      expect(new SquareCropWindow(axis, 4, offset).nudges).toEqual(expected);
    },
  );

  test.each([
    { maxOffset: 4, offset: 2, right: 3, left: 1 },
    { maxOffset: 5, offset: 2, right: 4, left: 0 },
    { maxOffset: 3, offset: 1, right: 2, left: 0 },
    { maxOffset: 16, offset: 8, right: 12, left: 4 },
  ])(
    "a nudge moves ceil(travel / 4): travel $maxOffset from $offset",
    ({ maxOffset, offset, right, left }) => {
      const window = new SquareCropWindow("horizontal", maxOffset, offset);
      expect(window.nudge("right")?.offset).toBe(right);
      expect(window.nudge("left")?.offset).toBe(left);
    },
  );

  test("a nudge stops at the edge instead of overshooting", () => {
    const window = new SquareCropWindow("vertical", 5, 4);
    expect(window.nudge("down")).toMatchObject({ offset: 5 });
    expect(window.nudge("down")?.nudge("down")).toBeUndefined();
  });

  test.each<[SquareCropWindow, CropNudge]>([
    [new SquareCropWindow("horizontal", 4, 0), "left"],
    [new SquareCropWindow("horizontal", 4, 4), "right"],
    [new SquareCropWindow("horizontal", 4, 2), "up"],
    [new SquareCropWindow("vertical", 4, 2), "left"],
    [new SquareCropWindow("vertical", 4, 0), "up"],
  ])("%o cannot nudge %s", (window, direction) => {
    expect(window.nudge(direction)).toBeUndefined();
  });

  test("nudging leaves the original window unchanged", () => {
    const window = new SquareCropWindow("horizontal", 4, 2);
    window.nudge("right");
    expect(window.offset).toBe(2);
  });
});
