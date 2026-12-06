import { describe, expect, spyOn, test } from "bun:test";
import { InvalidLinkError } from "../../domain/index.ts";
import { FakeImagePipeline } from "../../testing/fakes.ts";
import { SevenTvAdapter, SevenTvRequestError, SevenTvSearchError } from "./adapter.ts";
import { SevenTvFixtures as fx } from "./fixtures.ts";
import { defined } from "../../testing/assert.ts";

type GqlBody = { variables: { limit: number; filter: { category: string } } };

function gqlBody(calls: readonly { body?: unknown }[]): GqlBody {
  return defined(calls[0]).body as GqlBody;
}

function setup(routes: Record<string, unknown | Uint8Array | number>) {
  const calls: { url: string; body?: unknown }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const hit = routes[url];
    if (hit instanceof Response) return hit;
    if (typeof hit === "number") return new Response("nope", { status: hit });
    if (hit instanceof Uint8Array) return new Response(hit);
    if (hit === undefined) return new Response("not found", { status: 404 });
    return Response.json(hit);
  }) as typeof fetch;
  const pipeline = new FakeImagePipeline();
  const processed = pipeline.processed;
  const adapter = new SevenTvAdapter(pipeline, {
    fetch: fetchFn,
    enableEvents: false,
    pollIntervalMs: 0,
  });
  return { adapter, calls, processed };
}

const API = "https://7tv.io/v3";

describe("link resolution", () => {
  test("resolves an emote link to a SevenTvEmote", async () => {
    const { adapter } = setup({ [`${API}/emotes/${fx.EMOTE_ID}`]: fx.animatedEmote });
    expect(await adapter.resolveEmoteLink(`https://7tv.app/emotes/${fx.EMOTE_ID}`)).toEqual({
      id: fx.EMOTE_ID,
      name: "catJAM",
      animated: true,
    });
  });

  test("unparseable, wrong-kind and unknown links are InvalidLinkError", async () => {
    const { adapter } = setup({});
    await expect(adapter.resolveEmoteLink("nonsense")).rejects.toBeInstanceOf(InvalidLinkError);
    await expect(
      adapter.resolveEmoteLink(`https://7tv.app/users/${fx.USER_ID}`),
    ).rejects.toBeInstanceOf(InvalidLinkError);
    await expect(
      adapter.resolveEmoteLink(`https://7tv.app/emotes/${fx.EMOTE_ID}`),
    ).rejects.toBeInstanceOf(InvalidLinkError);
    await expect(
      adapter.resolveUserLink(`https://7tv.app/emotes/${fx.EMOTE_ID}`),
    ).rejects.toBeInstanceOf(InvalidLinkError);
  });

  test("resolves a user link; active set comes from the Twitch connection", async () => {
    const { adapter } = setup({ [`${API}/users/${fx.USER_ID}`]: fx.user });
    expect(await adapter.resolveUserLink(`https://7tv.app/users/${fx.USER_ID}`)).toEqual({
      id: fx.USER_ID,
      username: "pascii_",
      activeSetId: fx.SET_ID,
    });
  });

  test("user with no selected set has activeSetId null", async () => {
    const { adapter } = setup({ [`${API}/users/${fx.USER_ID}`]: fx.userWithoutSet });
    expect((await adapter.getUser(fx.USER_ID))?.activeSetId).toBeNull();
  });
});

describe("lookups", () => {
  test("getUser and getSet return null when missing", async () => {
    const { adapter } = setup({});
    expect(await adapter.getUser(fx.USER_ID)).toBeNull();
    expect(await adapter.getSet(fx.SET_ID)).toBeNull();
  });

  test("getSet accepts an omitted empty list but rejects an incomplete non-empty set", async () => {
    const path = `${API}/emote-sets/${fx.SET_ID}`;
    const empty = { id: fx.SET_ID, name: "Empty" };
    await expect(setup({ [path]: empty }).adapter.getSet(fx.SET_ID)).resolves.toEqual({
      ...empty,
      emotes: [],
    });
    await expect(
      setup({ [path]: { ...empty, emote_count: 1 } }).adapter.getSet(fx.SET_ID),
    ).rejects.toBeInstanceOf(SevenTvRequestError);
  });

  test("getSet mirrors aliases and skips emotes without data", async () => {
    const { adapter } = setup({ [`${API}/emote-sets/${fx.SET_ID}`]: fx.emoteSet });
    expect(await adapter.getSet(fx.SET_ID)).toEqual({
      id: fx.SET_ID,
      name: "Main",
      emotes: [
        { id: fx.EMOTE_ID, name: "jam", animated: true },
        { id: fx.STATIC_ID, name: "Okayge", animated: false },
      ],
    });
  });

  test("server errors are not swallowed as missing", async () => {
    const { adapter } = setup({ [`${API}/emote-sets/${fx.SET_ID}`]: 500 });
    await expect(adapter.getSet(fx.SET_ID)).rejects.toMatchObject({ status: 500 });
  });

  test("malformed 7TV REST responses are typed failures, not missing objects or runtime errors", async () => {
    const { adapter } = setup({
      [`${API}/emotes/${fx.EMOTE_ID}`]: {
        ...fx.animatedEmote,
        host: { ...fx.animatedEmote.host, files: [{}] },
      },
      [`${API}/emote-sets/${fx.SET_ID}`]: { ...fx.emoteSet, emotes: [null] },
      [`${API}/users/${fx.USER_ID}`]: { ...fx.user, connections: { platform: "TWITCH" } },
    });
    await expect(adapter.resolveEmoteLink(fx.EMOTE_ID)).rejects.toBeInstanceOf(SevenTvRequestError);
    await expect(adapter.getSet(fx.SET_ID)).rejects.toBeInstanceOf(SevenTvRequestError);
    await expect(adapter.getUser(fx.USER_ID)).rejects.toBeInstanceOf(SevenTvRequestError);
  });

  test("unparseable REST JSON preserves the syntax error as a cause", async () => {
    const { adapter } = setup({ [`${API}/users/${fx.USER_ID}`]: new Response("not JSON") });
    await expect(adapter.getUser(fx.USER_ID)).rejects.toMatchObject({
      status: 200,
      cause: expect.any(SyntaxError),
    });
  });
});

describe("exact name search", () => {
  test("requests name-only all-time popularity and takes the first case-insensitive exact name in ranked order", async () => {
    const items = ["PogChamp", "P.o.g", "pOG", "Pog"].map((name, i) => ({ name, id: `e${i}` }));
    const { adapter, calls } = setup({
      [`${API}/gql`]: { data: { emotes: { count: items.length, items } } },
    });
    expect(await adapter.findEmoteByExactName("Pog")).toEqual({
      id: "e2",
      name: "pOG",
      animated: false,
    });
    expect(calls[0]?.body).toMatchObject({
      variables: {
        query: "Pog",
        sort: { value: "popularity", order: "DESCENDING" },
        filter: { category: "TOP", exact_match: true, case_sensitive: false, ignore_tags: true },
      },
    });
  });

  test("partial and punctuation variants alone do not match", async () => {
    const items = [
      { name: "Cat-Jam", id: "1" },
      { name: "CatJamming", id: "2" },
    ];
    const { adapter } = setup({ [`${API}/gql`]: { data: { emotes: { count: 2, items } } } });
    expect(await adapter.findEmoteByExactName("catjam")).toBeNull();
  });

  test.each([
    503,
    { errors: [{ message: "unavailable" }], data: { emotes: { items: [] } } },
    {},
    { data: { emotes: { count: 1, items: [{ id: "x", name: null }] } } },
  ])("failed searches are not empty results (%p)", async (response) => {
    const { adapter } = setup({ [`${API}/gql`]: response });
    await expect(adapter.findEmoteByExactName("Pog")).rejects.toBeInstanceOf(SevenTvSearchError);
  });
});

describe("trending", () => {
  test("malformed Trending Fill data is a failure rather than an empty catalog", async () => {
    const { adapter } = setup({ [`${API}/gql`]: { data: { emotes: { count: "2", items: [] } } } });
    await expect(adapter.getTrending("day", 2)).rejects.toBeInstanceOf(SevenTvSearchError);
  });

  test("catalog candidates do not depend on image host metadata", async () => {
    const invalidHost = { ...fx.animatedEmote, host: 42 };
    const { adapter } = setup({
      [`${API}/gql`]: { data: { emotes: { count: 2, items: [invalidHost, fx.staticEmote] } } },
    });
    expect((await adapter.getTrending("week", 2)).map((emote) => emote.id)).toEqual([
      fx.EMOTE_ID,
      fx.STATIC_ID,
    ]);
  });

  test("maps period to category and returns emotes", async () => {
    const { adapter, calls } = setup({ [`${API}/gql`]: fx.trendingResponse });
    const emotes = await adapter.getTrending("week", 2);
    expect(emotes.map((e) => e.id)).toEqual([fx.EMOTE_ID, fx.STATIC_ID]);
    expect(gqlBody(calls).variables.filter.category).toBe("TRENDING_WEEK");
    expect(gqlBody(calls).variables.limit).toBe(2);
  });

  test.each([
    ["day", "TRENDING_DAY"],
    ["month", "TRENDING_MONTH"],
    ["all-time", "TOP"],
  ] as const)("period %s", async (period, category) => {
    const { adapter, calls } = setup({ [`${API}/gql`]: fx.trendingResponse });
    await adapter.getTrending(period, 5);
    expect(gqlBody(calls).variables.filter.category).toBe(category);
  });

  test("pages until the limit is reached and truncates", async () => {
    const page = (n: number) => ({
      data: {
        emotes: {
          count: 300,
          items: Array.from({ length: 100 }, (_, i) => ({ ...fx.staticEmote, id: `E${n}-${i}` })),
        },
      },
    });
    let n = 0;
    const calls: { variables: { page: number } }[] = [];
    const fetchFn = (async (_u: string, init?: RequestInit) => {
      calls.push(JSON.parse(String(defined(init).body)));
      return Response.json(page(++n));
    }) as unknown as typeof fetch;
    const adapter = new SevenTvAdapter(
      new FakeImagePipeline({ ok: false, reason: "unavailable" }),
      {
        fetch: fetchFn,
        enableEvents: false,
        pollIntervalMs: 0,
      },
    );
    const emotes = await adapter.getTrending("day", 150);
    expect(emotes).toHaveLength(150);
    expect(calls.map((c) => c.variables.page)).toEqual([1, 2]);
  });
});

describe("downloadImage", () => {
  const bytes = new Uint8Array([1, 2, 3]);

  test("animated: passes the best file and requested framing to the pipeline", async () => {
    const { adapter, calls, processed } = setup({
      [`${API}/emotes/${fx.EMOTE_ID}`]: fx.animatedEmote,
      [`https://cdn.7tv.app/emote/${fx.EMOTE_ID}/2x.webp`]: bytes,
    });
    const framing = { offset: 75 };
    const result = await adapter.downloadImage(fx.EMOTE_ID, framing);
    expect(result.ok).toBe(true);
    expect(calls[1]?.url).toBe(`https://cdn.7tv.app/emote/${fx.EMOTE_ID}/2x.webp`);
    expect(processed).toEqual([{ bytes, framing }]);
  });

  test("static: prefers the largest PNG", async () => {
    const { adapter, calls, processed } = setup({
      [`${API}/emotes/${fx.STATIC_ID}`]: fx.staticEmote,
      [`https://cdn.7tv.app/emote/${fx.STATIC_ID}/4x.png`]: bytes,
    });
    await adapter.downloadImage(fx.STATIC_ID);
    expect(calls[1]?.url).toBe(`https://cdn.7tv.app/emote/${fx.STATIC_ID}/4x.png`);
    expect(processed).toEqual([{ bytes, framing: "full-frame" }]);
  });

  test("unknown emote or failed CDN download is unavailable", async () => {
    const { adapter } = setup({ [`${API}/emotes/${fx.EMOTE_ID}`]: fx.animatedEmote });
    expect(await adapter.downloadImage("01MISSINGMISSINGMISSINGAAA")).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await adapter.downloadImage(fx.EMOTE_ID)).toEqual({ ok: false, reason: "unavailable" });
  });

  test("an invalid image host is logged as unavailable and is not fetched", async () => {
    const { adapter, calls } = setup({
      [`${API}/emotes/${fx.EMOTE_ID}`]: {
        ...fx.animatedEmote,
        host: { ...fx.animatedEmote.host, url: "//other.invalid/emote/x" },
      },
    });
    const logged = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await adapter.downloadImage(fx.EMOTE_ID)).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(calls).toHaveLength(1);
      expect(logged.mock.calls).toEqual([
        [
          expect.stringMatching(
            /seventv_image_unavailable operation=lookup_emote emote=\w+ retryable=false error=InvalidSevenTvPayloadError$/,
          ),
        ],
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  test("a transient metadata failure stays retryable rather than masquerading as an unusable image", async () => {
    const path = `${API}/emotes/${fx.EMOTE_ID}`;
    const routes: Record<string, unknown> = {
      [path]: 503,
      [`https://cdn.7tv.app/emote/${fx.EMOTE_ID}/2x.webp`]: bytes,
    };
    const { adapter } = setup(routes);
    expect(await adapter.downloadImage(fx.EMOTE_ID)).toEqual({ ok: false, reason: "retryable" });
    routes[path] = fx.animatedEmote;
    await expect(adapter.downloadImage(fx.EMOTE_ID)).resolves.toMatchObject({ ok: true });
  });

  test("a CDN outage does not classify an emote as permanently unavailable", async () => {
    const path = `https://cdn.7tv.app/emote/${fx.EMOTE_ID}/2x.webp`;
    const routes: Record<string, unknown> = {
      [`${API}/emotes/${fx.EMOTE_ID}`]: fx.animatedEmote,
      [path]: 503,
    };
    const { adapter } = setup(routes);
    expect(await adapter.downloadImage(fx.EMOTE_ID)).toEqual({ ok: false, reason: "retryable" });
    routes[path] = bytes;
    await expect(adapter.downloadImage(fx.EMOTE_ID)).resolves.toMatchObject({ ok: true });
  });

  test("passes through the pipeline's too-large verdict and preview image", async () => {
    const fetchFn = (async (u: string) =>
      u.includes("cdn")
        ? new Response(bytes)
        : Response.json(fx.animatedEmote)) as unknown as typeof fetch;
    const failure = {
      ok: false,
      reason: "too-large",
      previewImage: { bytes, animated: false },
    } as const;
    const adapter = new SevenTvAdapter(new FakeImagePipeline(failure), {
      fetch: fetchFn,
      enableEvents: false,
      pollIntervalMs: 0,
    });
    expect(await adapter.downloadImage(fx.EMOTE_ID)).toEqual(failure);
  });
});
