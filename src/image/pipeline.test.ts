import { describe, expect, spyOn, test } from "bun:test";
import sharp from "sharp";
import { SquareCropWindow, type EmojiImage } from "../domain/index.ts";
import { ImagePipeline } from "./pipeline.ts";
import { DiscordPort, type ImageResult } from "../ports/index.ts";
import { noOp } from "../testing/fakes.ts";

const LIMIT = DiscordPort.EMOJI_MAX_BYTES;

/** Deterministic noise so images do not compress well. */
function noise(length: number): Buffer<ArrayBuffer> {
  const buf = Buffer.alloc(length);
  let s = 2463534242;
  for (let i = 0; i < length; i++) {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    buf[i] = s & 0xff;
  }
  return buf;
}

async function staticFixture(size: number, format: "webp" | "avif" | "png") {
  return sharp(noise(size * size * 3), { raw: { width: size, height: size, channels: 3 } })
    .toFormat(format, format === "png" ? {} : { quality: 100 })
    .toBuffer();
}

async function animatedFixture(width: number, frames: number, height = width) {
  const raw = noise(width * height * 4 * frames);
  return sharp(raw, { raw: { width, height: height * frames, channels: 4, pageHeight: height } })
    .webp({ quality: 100, loop: 0, delay: new Array(frames).fill(50) })
    .toBuffer();
}

describe("ImagePipeline", () => {
  test("converts a static WebP to a PNG under the limit", async () => {
    const result = await new ImagePipeline().prepare(await staticFixture(128, "webp"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.animated).toBe(false);
    expect(result.image.bytes.length).toBeLessThan(LIMIT);
    const meta = await sharp(result.image.bytes).metadata();
    expect(meta.format).toBe("png");
  });

  test("converts a static AVIF to PNG", async () => {
    const result = await new ImagePipeline().prepare(await staticFixture(64, "avif"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((await sharp(result.image.bytes).metadata()).format).toBe("png");
  });

  test("trims transparent borders from a static image without losing partially transparent pixels", async () => {
    const width = 8;
    const height = 6;
    const data = Buffer.alloc(width * height * 4, Buffer.from([255, 0, 0, 0]));
    const pixels = Buffer.from([0, 255, 0, 1, 0, 255, 0, 255]);
    pixels.copy(data, (3 * width + 2) * 4);
    const input = await sharp(data, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer();

    const result = await new ImagePipeline().prepare(input);
    if (!result.ok) throw new Error("Expected a PNG upload image");
    expect(result.image.animated).toBe(false);
    const output = await sharp(result.image.bytes).raw().toBuffer({ resolveWithObject: true });
    expect(output.info).toMatchObject({ width: 2, height: 1, channels: 4 });
    expect(output.data).toEqual(pixels);

    const oversized = await new ImagePipeline({ maxBytes: 1 }).prepare(input);
    if (oversized.ok || oversized.reason !== "too-large")
      throw new Error("Expected a too-large image result");
    const still = await sharp(oversized.previewImage.bytes)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(still.info).toMatchObject({ width: 2, height: 1, channels: 4 });
    expect(still.data).toEqual(pixels);
  });

  test("counts faint 16-bit alpha when finding the crop before encoding", async () => {
    const width = 8;
    const height = 6;
    const data = new Uint16Array(width * height * 4);
    data.set([0, 65535, 0, 1, 0, 65535, 0, 65535], (3 * width + 2) * 4);
    const input = await sharp(data, { raw: { width, height, channels: 4 } })
      .toColourspace("rgb16")
      .png()
      .toBuffer();
    expect((await sharp(input).metadata()).depth).toBe("ushort");

    const result = await new ImagePipeline().prepare(input);
    if (!result.ok) throw new Error("Expected a PNG upload image");
    expect(await sharp(result.image.bytes).metadata()).toMatchObject({ width: 2, height: 1 });
  });

  test.each(["opaque", "transparent"] as const)(
    "keeps the full frame of a wide %s image",
    async (kind) => {
      const width = 96;
      const height = 24;
      const channels = kind === "opaque" ? 3 : 4;
      const data =
        kind === "opaque"
          ? Buffer.alloc(width * height * channels, 192)
          : Buffer.alloc(width * height * channels);
      const input = await sharp(data, { raw: { width, height, channels } }).png().toBuffer();

      const result = await new ImagePipeline().prepare(input);
      if (!result.ok) throw new Error("Expected a PNG upload image");
      const output = await sharp(result.image.bytes).raw().toBuffer({ resolveWithObject: true });
      expect(output.info).toMatchObject({ width, height, channels });
      expect(output.data).toEqual(data);
    },
  );

  test("downscales an oversized static image under the limit", async () => {
    const input = await staticFixture(600, "png");
    expect(input.length).toBeGreaterThan(LIMIT);
    const result = await new ImagePipeline().prepare(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.bytes.length).toBeLessThan(LIMIT);
    const meta = await sharp(result.image.bytes).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBeLessThan(600);
  });

  test("converts an animated WebP to an animated GIF under the limit", async () => {
    const input = await animatedFixture(96, 8);
    const result = await new ImagePipeline().prepare(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.animated).toBe(true);
    expect(result.image.bytes.length).toBeLessThan(LIMIT);
    const meta = await sharp(result.image.bytes, { animated: true }).metadata();
    expect(meta.format).toBe("gif");
    expect(meta.pages).toBeGreaterThan(1);
  });

  test("uses the same bounds across moving frames and the oversized still preview", async () => {
    const width = 10;
    const height = 9;
    const data = Buffer.alloc(width * height * 2 * 4);
    for (const [page, left, top] of [
      [0, 2, 1],
      [1, 7, 5],
    ] as const) {
      for (let y = top; y < top + 2; y++) {
        for (let x = left; x < left + 3; x++)
          data[(page * height * width + y * width + x) * 4 + 3] = 255;
      }
    }
    const input = await sharp(data, {
      raw: { width, height: height * 2, channels: 4, pageHeight: height },
    })
      .webp({ lossless: true, delay: [50, 90] })
      .toBuffer();

    const result = await new ImagePipeline().prepare(input);
    if (!result.ok) throw new Error("Expected a GIF upload image");
    expect(result.image.animated).toBe(true);
    const meta = await sharp(result.image.bytes, { animated: true }).metadata();
    expect(meta).toMatchObject({
      format: "gif",
      width: 8,
      pageHeight: 6,
      pages: 2,
      delay: [50, 90],
    });

    const firstAlpha = Buffer.alloc(8 * 6);
    firstAlpha.fill(255, 0, 3).fill(255, 8, 11);
    const secondAlpha = Buffer.alloc(8 * 6);
    secondAlpha.fill(255, 37, 40).fill(255, 45, 48);
    expect(
      await sharp(result.image.bytes, { page: 0 }).extractChannel("alpha").raw().toBuffer(),
    ).toEqual(firstAlpha);
    expect(
      await sharp(result.image.bytes, { page: 1 }).extractChannel("alpha").raw().toBuffer(),
    ).toEqual(secondAlpha);

    const oversized = await new ImagePipeline({ maxBytes: 1 }).prepare(input);
    if (oversized.ok || oversized.reason !== "too-large")
      throw new Error("Expected a too-large image result");
    const still = sharp(oversized.previewImage.bytes);
    expect(await still.metadata()).toMatchObject({ format: "png", width: 8, height: 6 });
    expect(await still.extractChannel("alpha").raw().toBuffer()).toEqual(firstAlpha);
  });

  test("shrinks a heavy animation by downscaling and dropping frames", async () => {
    const input = await animatedFixture(256, 30);
    const result = await new ImagePipeline().prepare(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.image.bytes.length).toBeLessThan(LIMIT);
    expect(result.image.animated).toBe(true);
  });

  test.each(["static", "animated"] as const)(
    "provides a still preview, not an upload image, when %s cannot fit",
    async (kind) => {
      const input =
        kind === "static" ? await staticFixture(200, "png") : await animatedFixture(128, 2);
      const result = await new ImagePipeline({ maxBytes: 100 }).prepare(input);
      if (result.ok || result.reason !== "too-large")
        throw new Error("Expected a too-large image result");
      expect(result).not.toHaveProperty("image");
      expect(result.previewImage.animated).toBe(false);
      expect(result.previewImage.bytes.byteLength).toBeLessThan(LIMIT);
      const meta = await sharp(result.previewImage.bytes).metadata();
      expect(meta.format).toBe("png");
      expect(meta.pages ?? 1).toBe(1);
      expect(meta.width).toBe(128);
    },
  );

  test("uses the centered rows of a tall image without stretching", async () => {
    const width = 3;
    const height = 8;
    const pixels = noise(width * height * 3);
    const input = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();
    const result = await new ImagePipeline().prepare(input, "square-crop");
    if (!result.ok) throw new Error("Expected a cropped PNG");
    const { data, info } = await sharp(result.image.bytes)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width, height: width });
    expect(data).toEqual(pixels.subarray(2 * width * 3, 5 * width * 3));
  });

  // The artwork sits at (1, 3) on a transparent canvas, so the crop must add the trim offset to the window offset.
  test.each([
    { wide: true, animated: false, offset: 1 },
    { wide: true, animated: false, offset: 3 },
    { wide: false, animated: false, offset: 1 },
    { wide: false, animated: false, offset: 3 },
    { wide: true, animated: true, offset: 1 },
    { wide: true, animated: true, offset: 3 },
    { wide: false, animated: true, offset: 1 },
    { wide: false, animated: true, offset: 3 },
  ])(
    "composes the trim and a mid-travel offset exactly (wide: $wide, animated: $animated, offset: $offset)",
    async ({ wide, animated, offset }) => {
      const width = wide ? 12 : 9;
      const height = wide ? 9 : 12;
      const artWidth = wide ? 8 : 4;
      const artHeight = wide ? 4 : 8;
      const frames = animated ? 2 : 1;
      const pixels = Buffer.alloc(width * height * frames * 4);
      for (let frame = 0; frame < frames; frame++) {
        for (let y = 0; y < artHeight; y++) {
          for (let x = 0; x < artWidth; x++) {
            const longAxis = wide ? x : y;
            // Moving frames each show part of the artwork; together they define one shared region.
            if (animated && (frame === 0 ? longAxis > 4 : longAxis < 3)) continue;
            const at = ((frame * height + y + 3) * width + x + 1) * 4;
            pixels[at + (animated ? frame : longAxis < 2 ? 2 : longAxis < 6 ? 0 : 1)] = 255;
            pixels[at + 3] = 255;
          }
        }
      }
      const source = sharp(pixels, {
        raw: { width, height: height * frames, channels: 4, pageHeight: height },
      });
      const input = await (animated
        ? source.webp({ lossless: true, delay: [50, 80] })
        : source.png()
      ).toBuffer();

      const result = await new ImagePipeline().prepare(input, { offset });
      if (!result.ok) throw new Error("Expected a cropped upload image");
      const { data, info } = await sharp(result.image.bytes, { animated: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ width: 4, height: 4 * frames });
      const expected = Buffer.alloc(4 * 4 * frames * 4);
      for (let frame = 0; frame < frames; frame++) {
        for (let y = 0; y < 4; y++) {
          for (let x = 0; x < 4; x++) {
            const from =
              ((frame * height + 3 + y + (wide ? 0 : offset)) * width +
                1 +
                x +
                (wide ? offset : 0)) *
              4;
            pixels.copy(expected, ((frame * 4 + y) * 4 + x) * 4, from, from + 4);
          }
        }
      }
      expect(data).toEqual(expected);
    },
  );

  test("a rectangular canvas with square artwork does not offer a crop window", async () => {
    const width = 8;
    const height = 6;
    const pixels = Buffer.alloc(width * height * 4);
    pixels.fill(255, (2 * width + 3) * 4, (2 * width + 5) * 4);
    pixels.fill(255, (3 * width + 3) * 4, (3 * width + 5) * 4);
    const input = await sharp(pixels, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer();
    const result = await new ImagePipeline().prepare(input);
    if (!result.ok) throw new Error("Expected the trimmed image");
    expect(result.cropWindow).toBeUndefined();
    expect(await sharp(result.image.bytes).metadata()).toMatchObject({ width: 2, height: 2 });
  });

  test.each([-100, 100])(
    "clamps the saved square offset %i to the current source",
    async (offset) => {
      const width = 7;
      const height = 3;
      const pixels = noise(width * height * 3);
      const input = await sharp(pixels, { raw: { width, height, channels: 3 } })
        .png()
        .toBuffer();
      const result = await new ImagePipeline().prepare(input, { offset });
      if (!result.ok) throw new Error("Expected the cropped image");
      const left = offset < 0 ? 0 : 4;
      expect(result.cropWindow).toEqual(new SquareCropWindow("horizontal", 4, left));
      expect(await sharp(result.image.bytes).raw().toBuffer()).toEqual(
        Buffer.concat(
          [0, 1, 2].map((y) =>
            pixels.subarray((y * width + left) * 3, (y * width + left + height) * 3),
          ),
        ),
      );
    },
  );

  test("an oversized animated crop retains animation but has no upload image", async () => {
    const result = await new ImagePipeline({ maxBytes: 1 }).prepare(
      await animatedFixture(28, 2, 16),
      "square-crop",
    );
    if (result.ok || result.reason !== "too-large") throw new Error("Expected a blocked crop");
    expect(result).not.toHaveProperty("image");
    expect(result.previewImage.animated).toBe(true);
    expect(await sharp(result.previewImage.bytes, { animated: true }).metadata()).toMatchObject({
      format: "gif",
      pages: 2,
      width: 16,
      pageHeight: 16,
    });
  });

  describe("crop sheet", () => {
    const sheetWidth = 5 * ImagePipeline.SHEET_TILE_EDGE + 4 * ImagePipeline.SHEET_TILE_GAP;

    const sheetOf = (result: ImageResult) => ("cropSheet" in result ? result.cropSheet : undefined);
    const sheetRequest = { cropSheet: true };
    const wideFixture = () =>
      sharp(noise(20 * 8 * 3), { raw: { width: 20, height: 8, channels: 3 } })
        .png()
        .toBuffer();

    test("no sheet is rendered unless the caller asks for one", async () => {
      const result = await new ImagePipeline().prepare(await wideFixture());
      expect(result.ok).toBe(true);
      expect(sheetOf(result)).toBeUndefined();
    });

    test("a failed sheet drops only the sheet and keeps the image importable", async () => {
      class FailingSheet extends ImagePipeline {
        protected override composeCropSheet(): Promise<EmojiImage> {
          return Promise.reject(new Error("sheet failed"));
        }
      }
      const result = await new FailingSheet().prepare(
        await wideFixture(),
        "full-frame",
        sheetRequest,
      );
      if (!result.ok) throw new Error("Expected an importable image");
      expect(result.cropWindow).toBeDefined();
      expect(result.cropSheet).toBeUndefined();
    });

    test.each([
      { orientation: "wide", width: 20, height: 8 },
      { orientation: "tall", width: 8, height: 20 },
    ])("a $orientation image returns a PNG sheet of five tiles", async ({ width, height }) => {
      const input = await sharp(noise(width * height * 3), {
        raw: { width, height, channels: 3 },
      })
        .png()
        .toBuffer();
      const result = await new ImagePipeline().prepare(input, "full-frame", sheetRequest);
      if (!result.ok || !result.cropSheet) throw new Error("Expected a crop sheet");
      expect(result.cropSheet.animated).toBe(false);
      expect(await sharp(result.cropSheet.bytes).metadata()).toMatchObject({
        format: "png",
        width: sheetWidth,
        height: ImagePipeline.SHEET_TILE_EDGE,
      });
    });

    test("tiles show the candidate squares in order", async () => {
      const width = 12;
      const height = 4;
      const pixels = Buffer.alloc(width * height * 3);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) pixels[(y * width + x) * 3] = x * 20;
      const input = await sharp(pixels, { raw: { width, height, channels: 3 } })
        .png()
        .toBuffer();
      const result = await new ImagePipeline().prepare(input, "full-frame", sheetRequest);
      if (!result.ok || !result.cropSheet) throw new Error("Expected a crop sheet");
      const { data, info } = await sharp(result.cropSheet.bytes)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const reds = [0, 1, 2, 3, 4].map((tile) => {
        const centerX = tile * (ImagePipeline.SHEET_TILE_EDGE + ImagePipeline.SHEET_TILE_GAP) + 48;
        return data[(48 * info.width + centerX) * info.channels] ?? 0;
      });
      expect(reds).toEqual([...reds].sort((a, b) => a - b));
      expect(new Set(reds).size).toBe(5);
    });

    test("an oversized image still returns its sheet", async () => {
      const input = await sharp(noise(20 * 8 * 3), { raw: { width: 20, height: 8, channels: 3 } })
        .png()
        .toBuffer();
      const result = await new ImagePipeline({ maxBytes: 1 }).prepare(
        input,
        "full-frame",
        sheetRequest,
      );
      if (result.ok || result.reason !== "too-large") throw new Error("Expected too-large");
      expect(result.cropSheet).toBeDefined();
    });

    test("an animated source gives an animated GIF sheet that keeps every frame", async () => {
      const frames = 2;
      const width = 20;
      const height = 8;
      const raw = Buffer.concat([
        Buffer.alloc(width * height * 4, Buffer.from([255, 0, 0, 255])),
        Buffer.alloc(width * height * 4, Buffer.from([0, 0, 255, 255])),
      ]);
      const input = await sharp(raw, {
        raw: { width, height: height * frames, channels: 4, pageHeight: height },
      })
        .webp({ lossless: true, loop: 0, delay: [50, 50] })
        .toBuffer();
      const result = await new ImagePipeline().prepare(input, "full-frame", sheetRequest);
      if (!result.ok || !result.cropSheet) throw new Error("Expected a crop sheet");
      expect(result.cropSheet.animated).toBe(true);
      expect(await sharp(result.cropSheet.bytes, { animated: true }).metadata()).toMatchObject({
        format: "gif",
        pages: frames,
        width: sheetWidth,
        pageHeight: ImagePipeline.SHEET_TILE_EDGE,
        delay: [50, 50],
      });
      const firstPixel = async (page: number) => {
        if (!result.cropSheet) throw new Error("Expected a crop sheet");
        const data = await sharp(result.cropSheet.bytes, { page }).raw().toBuffer();
        return [...data.subarray(0, 3)];
      };
      expect(await firstPixel(0)).toEqual([255, 0, 0]);
      expect(await firstPixel(1)).toEqual([0, 0, 255]);
    });

    test("square art and a chosen framing return no sheet", async () => {
      const square = await staticFixture(16, "png");
      const squareResult = await new ImagePipeline().prepare(square, "full-frame", sheetRequest);
      expect(squareResult.ok).toBe(true);
      expect(sheetOf(squareResult)).toBeUndefined();
      const wide = await sharp(noise(20 * 8 * 3), { raw: { width: 20, height: 8, channels: 3 } })
        .png()
        .toBuffer();
      for (const framing of ["square-crop", { offset: 4 }] as const) {
        const result = await new ImagePipeline().prepare(wide, framing, sheetRequest);
        expect(result.ok).toBe(true);
        expect(sheetOf(result)).toBeUndefined();
      }
    });
  });

  test("reports unavailable for bytes that are not an image", async () => {
    const warn = spyOn(console, "warn").mockImplementation(noOp);
    try {
      const result = await new ImagePipeline().prepare(new TextEncoder().encode("not an image"));
      expect(result).toEqual({ ok: false, reason: "unavailable" });
      expect(warn.mock.calls).toEqual([
        [expect.stringMatching(/image_prepare_failed operation=probe_image error=Error$/)],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
