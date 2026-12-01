import sharp, { type Metadata, type Region, type Sharp } from "sharp";
import type { EmoteFraming } from "../domain/index.ts";
import { Logger, LogLevel } from "../logger.ts";
import type { ImageResult, SquareCropWindow } from "../ports/index.ts";

export interface PrepareOptions {
  /** Defaults to Discord's 256 KB emoji limit. Output must be strictly smaller. */
  maxBytes?: number;
}

/**
 * Convert a downloaded 7TV image (AVIF, WebP, GIF, PNG, animated or not) to
 * what Discord accepts: PNG for static, GIF for animated, under the size limit.
 * Trim transparent borders before resizing, using the same crop for all frames.
 * If conversion cannot fit, return a preview without an upload image.
 */
export class ImagePipeline {
  public static readonly DISCORD_EMOJI_MAX_BYTES = 256 * 1024;

  private static readonly SIZES = [128, 96, 64, 48, 32];
  private static readonly COLOURS = [256, 128, 64, 32];

  private readonly maxBytes: number;

  public constructor(options: PrepareOptions = {}) {
    this.maxBytes = options.maxBytes ?? ImagePipeline.DISCORD_EMOJI_MAX_BYTES;
  }

  /**
   * `declaredAnimated` is 7TV's own flag; the pipeline probes the bytes itself,
   * so it is only a hint for subclasses (tests) that skip probing.
   */
  public async prepare(input: Uint8Array, _declaredAnimated?: boolean, framing: EmoteFraming = "full-frame"): Promise<ImageResult> {
    let operation = "probe_image";
    try {
      const meta = await sharp(input, { animated: true }).metadata();
      const animated = (meta.pages ?? 1) > 1;
      operation = "find_visible_bounds";
      const bounds = await this.transparentBorderCrop(input, meta);
      const width = bounds?.width ?? meta.width;
      const height = bounds?.height ?? meta.pageHeight ?? meta.height;
      const side = Math.min(width, height);
      const maxOffset = Math.abs(width - height);
      const requestedOffset = typeof framing === "object" && Number.isFinite(framing.offset) ? framing.offset : Math.floor(maxOffset / 2);
      const cropWindow: SquareCropWindow | undefined = maxOffset && bounds !== null ? {
        axis: width > height ? "horizontal" : "vertical",
        offset: Math.max(0, Math.min(maxOffset, Math.floor(requestedOffset))),
        maxOffset,
      } : undefined;
      const squareCrop = framing === "full-frame" ? undefined : cropWindow;
      // Compose trim and framing in source coordinates; do not extract a different region per frame.
      const crop = squareCrop ? {
        left: (bounds?.left ?? 0) + (squareCrop.axis === "horizontal" ? squareCrop.offset : 0),
        top: (bounds?.top ?? 0) + (squareCrop.axis === "vertical" ? squareCrop.offset : 0),
        width: side,
        height: side,
      } : bounds ?? undefined;
      const longest = squareCrop ? side : Math.max(width, height);
      operation = animated ? "encode_gif" : "encode_png";
      const bytes = animated
        ? await this.shrinkAnimated(input, meta, crop, longest, Boolean(squareCrop))
        : await this.shrinkStatic(input, crop, longest);
      if (bytes && bytes.length < this.maxBytes) return { ok: true, image: { bytes, animated }, cropWindow };
      if (bytes) return { ok: false, reason: "too-large", previewImage: { bytes, animated }, cropWindow };

      operation = "encode_preview";
      const preview = await this.openFrame(input, crop)
        .resize(128, 128, { fit: "inside", withoutEnlargement: true })
        .png()
        .toBuffer();
      return { ok: false, reason: "too-large", previewImage: { bytes: preview, animated: false }, cropWindow };
    } catch (error) {
      Logger.write(LogLevel.warn, `image_prepare_failed operation=${operation} ${Logger.failure(error)}`);
      return { ok: false, reason: "unavailable" };
    }
  }

  private async transparentBorderCrop(input: Uint8Array, meta: Metadata): Promise<Region | null | undefined> {
    if (!meta.hasAlpha) return undefined;
    const frameHeight = meta.pageHeight ?? meta.height;
    let left = meta.width;
    let top = frameHeight;
    let right = -1;
    let bottom = -1;
    // Do not quantize faint 16-bit alpha to zero while looking for visible pixels.
    const sixteenBitAlpha = meta.depth === "ushort";
    // Scan the source frames before resizing or dropping any, so motion does not change the framing.
    for (let page = 0; page < (meta.pages ?? 1); page++) {
      const { data, info } = await sharp(input, { page })
        .ensureAlpha()
        .toColourspace(sixteenBitAlpha ? "rgb16" : "srgb")
        .extractChannel("alpha")
        .raw({ depth: sixteenBitAlpha ? "ushort" : "uchar" })
        .toBuffer({ resolveWithObject: true });
      const alpha = sixteenBitAlpha ? new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2) : data;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (alpha[y * info.width + x] === 0) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      }
      if (left === 0 && top === 0 && right === meta.width - 1 && bottom === frameHeight - 1) return undefined;
    }
    if (right < 0) return null; // No artwork to frame; keep the original canvas.
    return { left, top, width: right - left + 1, height: bottom - top + 1 };
  }

  private openFrame(input: Uint8Array, crop: Region | undefined, page = 0): Sharp {
    const frame = sharp(input, { page });
    return crop ? frame.extract(crop) : frame;
  }

  private async shrinkStatic(input: Uint8Array, crop: Region | undefined, longest: number): Promise<Uint8Array | null> {
    const sizes = [longest, ...ImagePipeline.SIZES.filter((s) => s < longest)];
    for (const size of sizes) {
      for (const colours of [undefined, ...ImagePipeline.COLOURS.slice(1)]) {
        const out = await this.openFrame(input, crop)
          .resize(size, size, { fit: "inside", withoutEnlargement: true })
          .png(colours ? { palette: true, colours } : { compressionLevel: 9 })
          .toBuffer();
        if (out.length < this.maxBytes) return out;
      }
    }
    return null;
  }

  private async shrinkAnimated(input: Uint8Array, meta: Metadata, crop: Region | undefined, longest: number, squareCrop: boolean): Promise<Uint8Array | null> {
    const pages = meta.pages ?? 1;
    const start = Math.min(longest, 128);
    const sizes = [start, ...ImagePipeline.SIZES.filter((s) => s < start)];
    const delays = meta.delay ?? [];
    let smallestCrop: Buffer | null = null;
    for (const size of sizes) {
      for (const keepEvery of [1, 2, 3, 4]) {
        for (const colours of ImagePipeline.COLOURS) {
          const out = await this.encodeGif(input, crop, size, keepEvery, colours, pages, delays, squareCrop);
          if (!out) continue;
          if (out.length < this.maxBytes) return out;
          if (squareCrop && (!smallestCrop || out.length < smallestCrop.length)) smallestCrop = out;
        }
      }
    }
    return smallestCrop;
  }

  private async encodeGif(
    input: Uint8Array,
    crop: Region | undefined,
    size: number,
    keepEvery: number,
    colours: number,
    pages: number,
    delays: number[],
    keepDuplicateFrames: boolean,
  ): Promise<Buffer | null> {
    const kept: number[] = [];
    for (let i = 0; i < pages; i += keepEvery) kept.push(i);
    if (kept.length < 2) return null;
    const newDelays = kept.map((from, k) => {
      const to = kept[k + 1] ?? pages;
      let sum = 0;
      for (let i = from; i < to; i++) sum += delays[i] ?? 100;
      return sum;
    });
    const frames = await Promise.all(
      kept.map((page) =>
        this.openFrame(input, crop, page)
          .resize(size, size, { fit: "inside", withoutEnlargement: true })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true }),
      ),
    );
    const [first] = frames;
    if (!first) return null;
    const { width, height } = first.info;
    const raw = Buffer.concat(frames.map((f) => f.data));
    return sharp(raw, {
      raw: { width, height: height * frames.length, channels: 4, pageHeight: height },
    })
      .gif({ colours, loop: 0, delay: newDelays, effort: 3, keepDuplicateFrames })
      .toBuffer();
  }
}
