import sharp, { type Metadata, type Region, type Sharp } from "sharp";
import { SquareCropWindow, type EmojiImage, type EmoteFraming } from "../domain/index.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { DiscordPort, type ImageOptions, type ImageResult } from "../ports/index.ts";

/** Opens one frame of the source image, counting from 0. */
type FrameReader = (page: number) => Sharp;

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
  /** Discord shows emojis at 128 pixels or less, so a larger upload only wastes bytes. */
  private static readonly MAX_EDGE = 128;
  /** Edge lengths to try, largest first, until the result fits. */
  // biome-ignore lint/style/noMagicNumbers: a table of values that the constant's name explains.
  private static readonly SIZES = [ImagePipeline.MAX_EDGE, 96, 64, 48, 32];
  /** Palette sizes to try, richest first; 256 is the most a GIF holds. */
  // biome-ignore lint/style/noMagicNumbers: a table of values that the constant's name explains.
  private static readonly COLOURS = [256, 128, 64, 32];
  /** A smaller palette does not halve a GIF, so an output this far over the limit skips the rest. */
  private static readonly HOPELESS_FACTOR = 2;
  /** Dropping more than three frames in four makes an animation unreadable. */
  private static readonly MAX_FRAME_STEP = 4;
  /** Each crop candidate on the crop sheet is drawn this many pixels square. */
  public static readonly SHEET_TILE_EDGE = 96;
  /** Transparent pixels between sheet tiles, so neighbouring candidates read as separate. */
  public static readonly SHEET_TILE_GAP = 8;
  /** The most frames an animated crop sheet keeps; longer animations are sampled evenly. */
  private static readonly MAX_SHEET_FRAMES = 50;
  /** Applied to frames whose source names no delay. */
  private static readonly DEFAULT_FRAME_DELAY_MS = 100;

  private readonly maxBytes: number;

  public constructor(options: PrepareOptions = {}) {
    this.maxBytes = options.maxBytes ?? DiscordPort.EMOJI_MAX_BYTES;
  }

  public async prepare(
    input: Uint8Array,
    framing: EmoteFraming = "full-frame",
    options: ImageOptions = {},
  ): Promise<ImageResult> {
    let operation = "probe_image";
    try {
      const meta = await sharp(input, { animated: true }).metadata();
      const animated = (meta.pages ?? 1) > 1;
      operation = "decode_frames";
      const frames = await this.frameReader(input, meta);
      operation = "find_visible_bounds";
      const bounds = await this.transparentBorderCrop(frames, meta);
      const width = bounds?.width ?? meta.width;
      const height = bounds?.height ?? meta.pageHeight ?? meta.height;
      const side = Math.min(width, height);
      const cropWindow =
        bounds === null ? undefined : SquareCropWindow.over(width, height, framing);
      const squareCrop = framing === "full-frame" ? undefined : cropWindow;
      // Compose trim and framing in source coordinates; do not extract a different region per frame.
      const crop = squareCrop
        ? {
            left: (bounds?.left ?? 0) + (squareCrop.axis === "horizontal" ? squareCrop.offset : 0),
            top: (bounds?.top ?? 0) + (squareCrop.axis === "vertical" ? squareCrop.offset : 0),
            width: side,
            height: side,
          }
        : (bounds ?? undefined);
      const longest = squareCrop ? side : Math.max(width, height);
      const cropSheet =
        options.cropSheet && framing === "full-frame" && cropWindow
          ? await this.renderCropSheet(
              frames,
              meta,
              cropWindow.candidates().map((candidate) => ({
                left:
                  (bounds?.left ?? 0) + (candidate.axis === "horizontal" ? candidate.offset : 0),
                top: (bounds?.top ?? 0) + (candidate.axis === "vertical" ? candidate.offset : 0),
                width: side,
                height: side,
              })),
            )
          : undefined;
      operation = animated ? "encode_gif" : "encode_png";
      const bytes = animated
        ? await this.shrinkAnimated(frames, meta, crop, longest, Boolean(squareCrop))
        : await this.shrinkStatic(frames, crop, longest);
      if (bytes && bytes.length < this.maxBytes)
        return { ok: true, image: { bytes, animated }, cropWindow, cropSheet };
      if (bytes)
        return {
          ok: false,
          reason: "too-large",
          previewImage: { bytes, animated },
          cropWindow,
          cropSheet,
        };

      operation = "encode_preview";
      const preview = await this.openFrame(frames, crop)
        .resize(ImagePipeline.MAX_EDGE, ImagePipeline.MAX_EDGE, {
          fit: "inside",
          withoutEnlargement: true,
        })
        .png()
        .toBuffer();
      return {
        ok: false,
        reason: "too-large",
        previewImage: { bytes: preview, animated: false },
        cropWindow,
        cropSheet,
      };
    } catch (error) {
      logger.write(
        LogLevel.Warn,
        `image_prepare_failed operation=${operation} ${Logger.failure(error)}`,
      );
      return { ok: false, reason: "unavailable" };
    }
  }

  /**
   * Decode an animation once. Asking for one page at a time replays the earlier frames on every
   * read, which costs a long animation tens of seconds per pass.
   * Static and 16-bit sources are read from the file, which keeps their full depth.
   */
  private async frameReader(input: Uint8Array, meta: Metadata): Promise<FrameReader> {
    const pages = meta.pages ?? 1;
    if (pages < 2 || meta.depth !== "uchar") return (page) => sharp(input, { page });
    const { data, info } = await sharp(input, { animated: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, channels } = info;
    const height = info.height / pages;
    const frameBytes = width * height * channels;
    return (page) =>
      sharp(data.subarray(page * frameBytes, (page + 1) * frameBytes), {
        raw: { width, height, channels },
      });
  }

  /**
   * The sheet only helps the admin choose, so a failure drops the sheet and keeps the emote
   * importable. The preview then offers the crop select without the picture.
   */
  private async renderCropSheet(
    source: FrameReader,
    meta: Metadata,
    squares: readonly Region[],
  ): Promise<EmojiImage | undefined> {
    try {
      return await this.composeCropSheet(source, meta, squares);
    } catch (error) {
      logger.write(
        LogLevel.Warn,
        `image_crop_sheet_failed operation=render_crop_sheet ${Logger.failure(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Every candidate square, left to right. An animated source gives an animated GIF, so the admin
   * judges each crop over the whole motion, not one frame; a static source gives a PNG.
   * Protected so a test can make the sheet fail without making the whole image fail.
   */
  protected async composeCropSheet(
    source: FrameReader,
    meta: Metadata,
    squares: readonly Region[],
  ): Promise<EmojiImage> {
    const pages = meta.pages ?? 1;
    if (pages < 2)
      return {
        bytes: await (await this.sheetFrame(source, squares, 0)).png().toBuffer(),
        animated: false,
      };
    // Keep the sheet's work bounded for long animations by sampling frames evenly.
    const keepEvery = Math.ceil(pages / ImagePipeline.MAX_SHEET_FRAMES);
    const kept = ImagePipeline.keptPages(pages, keepEvery);
    const frames: Buffer[] = [];
    let info: { width: number; height: number } | undefined;
    for (const page of kept) {
      const frame = await (await this.sheetFrame(source, squares, page))
        .raw()
        .toBuffer({ resolveWithObject: true });
      frames.push(frame.data);
      info = frame.info;
    }
    if (!info) throw new Error("An animated source produced no sheet frames");
    const bytes = await sharp(Buffer.concat(frames), {
      raw: {
        width: info.width,
        height: info.height * frames.length,
        channels: 4,
        pageHeight: info.height,
      },
    })
      .gif({ loop: 0, delay: ImagePipeline.keptDelays(kept, pages, meta.delay ?? []), effort: 3 })
      .toBuffer();
    return { bytes, animated: true };
  }

  /** One page of the sheet: the candidate squares of that source page side by side. */
  private async sheetFrame(
    source: FrameReader,
    squares: readonly Region[],
    page: number,
  ): Promise<Sharp> {
    const edge = ImagePipeline.SHEET_TILE_EDGE;
    const tiles = squares.map(async (square, index) => ({
      input: await this.openFrame(source, square, page).resize(edge, edge).png().toBuffer(),
      left: index * (edge + ImagePipeline.SHEET_TILE_GAP),
      top: 0,
    }));
    return sharp({
      create: {
        width: squares.length * edge + (squares.length - 1) * ImagePipeline.SHEET_TILE_GAP,
        height: edge,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    }).composite(await Promise.all(tiles));
  }

  private async transparentBorderCrop(
    source: FrameReader,
    meta: Metadata,
  ): Promise<Region | null | undefined> {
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
      const { data, info } = await source(page)
        .ensureAlpha()
        .toColourspace(sixteenBitAlpha ? "rgb16" : "srgb")
        .extractChannel("alpha")
        .raw({ depth: sixteenBitAlpha ? "ushort" : "uchar" })
        .toBuffer({ resolveWithObject: true });
      const alpha = sixteenBitAlpha
        ? new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
        : data;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (alpha[y * info.width + x] === 0) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      }
      if (left === 0 && top === 0 && right === meta.width - 1 && bottom === frameHeight - 1)
        return undefined;
    }
    if (right < 0) return null; // No artwork to frame; keep the original canvas.
    return { left, top, width: right - left + 1, height: bottom - top + 1 };
  }

  private openFrame(source: FrameReader, crop: Region | undefined, page = 0): Sharp {
    const frame = source(page);
    return crop ? frame.extract(crop) : frame;
  }

  private async shrinkStatic(
    source: FrameReader,
    crop: Region | undefined,
    longest: number,
  ): Promise<Uint8Array | null> {
    const sizes = [longest, ...ImagePipeline.SIZES.filter((s) => s < longest)];
    for (const size of sizes) {
      for (const colours of [undefined, ...ImagePipeline.COLOURS.slice(1)]) {
        const out = await this.openFrame(source, crop)
          .resize(size, size, { fit: "inside", withoutEnlargement: true })
          .png(colours ? { palette: true, colours } : { compressionLevel: 9 })
          .toBuffer();
        if (out.length < this.maxBytes) return out;
      }
    }
    return null;
  }

  private async shrinkAnimated(
    source: FrameReader,
    meta: Metadata,
    crop: Region | undefined,
    longest: number,
    squareCrop: boolean,
  ): Promise<Uint8Array | null> {
    const pages = meta.pages ?? 1;
    const start = Math.min(longest, ImagePipeline.MAX_EDGE);
    const sizes = [start, ...ImagePipeline.SIZES.filter((s) => s < start)];
    const delays = meta.delay ?? [];
    let smallestCrop: Buffer | null = null;
    for (const size of sizes) {
      // Every attempt at this size draws from the same resized frames.
      const resized = await Promise.all(
        Array.from({ length: pages }, (_, page) =>
          this.openFrame(source, crop, page)
            .resize(size, size, { fit: "inside", withoutEnlargement: true })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true }),
        ),
      );
      const [first] = resized;
      if (!first) return null;
      const { width, height } = first.info;
      for (let keepEvery = 1; keepEvery <= ImagePipeline.MAX_FRAME_STEP; keepEvery++) {
        const kept = ImagePipeline.keptPages(pages, keepEvery);
        if (kept.length < 2) continue;
        const raw = Buffer.concat(
          resized.filter((_, page) => page % keepEvery === 0).map((f) => f.data),
        );
        const delay = ImagePipeline.keptDelays(kept, pages, delays);
        for (const colours of ImagePipeline.COLOURS) {
          const out = await sharp(raw, {
            raw: { width, height: height * kept.length, channels: 4, pageHeight: height },
          })
            .gif({ colours, loop: 0, delay, effort: 3, keepDuplicateFrames: squareCrop })
            .toBuffer();
          if (out.length < this.maxBytes) return out;
          if (squareCrop && (!smallestCrop || out.length < smallestCrop.length)) smallestCrop = out;
          if (out.length >= this.maxBytes * ImagePipeline.HOPELESS_FACTOR) break;
        }
      }
    }
    return smallestCrop;
  }

  private static keptPages(pages: number, keepEvery: number): number[] {
    const kept: number[] = [];
    for (let i = 0; i < pages; i += keepEvery) kept.push(i);
    return kept;
  }

  /** Each kept frame lasts as long as the frames it stands for, so the animation keeps its speed. */
  private static keptDelays(
    kept: readonly number[],
    pages: number,
    delays: readonly number[],
  ): number[] {
    return kept.map((from, k) => {
      const to = kept[k + 1] ?? pages;
      let sum = 0;
      for (let i = from; i < to; i++) sum += delays[i] ?? ImagePipeline.DEFAULT_FRAME_DELAY_MS;
      return sum;
    });
  }
}
