import { describe, expect, test } from "bun:test";
import { animatedEmote } from "./fixtures.ts";
import { sourceUrl, type ApiEmote } from "./mapping.ts";

describe("sourceUrl", () => {
  test("never picks AVIF for an animated emote, even when it is the smallest", () => {
    const url = sourceUrl(animatedEmote as ApiEmote);
    expect(url).not.toContain(".avif");
    expect(url).toMatch(/\.(webp|gif)$/);
  });

  test("an animated emote with only AVIF has no usable source", () => {
    const emote = {
      ...animatedEmote,
      host: {
        ...animatedEmote.host,
        files: animatedEmote.host.files.filter((f) => f.format === "AVIF"),
      },
    };
    expect(sourceUrl(emote as ApiEmote)).toBeNull();
  });
});
