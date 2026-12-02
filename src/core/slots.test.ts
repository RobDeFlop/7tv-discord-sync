import { describe, expect, test } from "bun:test";
import { SyncCore } from "./index.ts";
import { InvalidLinkError, ManagedEmote } from "../domain/index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore } from "../testing/fakes.ts";

/** Request an emote by id through the public prepare and confirm entry points. */
async function addRequestedEmote(core: SyncCore, server: string, id: string, name?: string) {
  const proposal = await core.prepareEmoteAdd(server, `https://7tv.app/emotes/${id}`);
  if (proposal.kind === "refused" || proposal.kind === "not-importable") throw new Error(`Expected an importable preview for ${id}`);
  return core.addEmote(server, proposal, name);
}

const S = "server-1";

function setup(opts: { boostLevel?: number } = {}) {
  const discord = new FakeDiscord();
  discord.addServer(S, { boostLevel: opts.boostLevel ?? 0 });
  const sevenTv = new FakeSevenTv();
  const store = new FakeStore();
  const core = new SyncCore(sevenTv, discord, store);
  const names = (animated?: boolean) =>
    discord
      .emojis(S)
      .filter((e) => animated === undefined || e.animated === animated)
      .map((e) => e.name)
      .sort();
  return { discord, sevenTv, store, core, names };
}

const errors = (r: { feedback: { level: string; text: string }[] }) => r.feedback.filter((f) => f.level === "error");

describe("Reserved Slots", () => {
  test("hand-added emojis become Reserved and are never touched; hand-deleted ones free their slot", async () => {
    const { discord, core } = setup();
    const a = discord.seedEmoji(S, { name: "handA", animated: false });
    discord.seedEmoji(S, { name: "handB", animated: true });
    await core.reconcile(S);
    expect((await core.status(S)).quotas.static.byTier.reserved).toBe(1);
    expect((await core.status(S)).quotas.animated.byTier.reserved).toBe(1);

    discord.removeEmojiByHand(S, a.id);
    await core.reconcile(S);
    const st = await core.status(S);
    expect(st.quotas.static.used).toBe(0);
    expect(st.quotas.static.free).toBe(50);
  });
});

describe("add", () => {
  test("creates a Requested Emote named after the 7TV emote", async () => {
    const { sevenTv, core, names, discord } = setup();
    sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
    const r = await addRequestedEmote(core, S, "e1");
    expect(errors(r)).toEqual([]);
    expect(names()).toEqual(["Pog"]);
    expect(discord.emojis(S)[0]!.animated).toBe(false);
    expect((await core.status(S)).quotas.static.byTier.requested).toBe(1);
  });

  test("optional name overrides the 7TV name", async () => {
    const { sevenTv, core, names } = setup();
    sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
    await addRequestedEmote(core, S, "e1", "mine");
    expect(names()).toEqual(["mine"]);
  });

  test("invalid link gives a helpful error and creates nothing", async () => {
    const { core, names } = setup();
    await expect(core.prepareEmoteAdd(S, "https://example.com/nope")).rejects.toBeInstanceOf(InvalidLinkError);
    expect(names()).toEqual([]);
  });

  test("names are sanitised to [A-Za-z0-9_] and 2-32 chars", async () => {
    const { sevenTv, core, names } = setup();
    sevenTv.addEmote({ id: "e1", name: "cat-face!", animated: false });
    sevenTv.addEmote({ id: "e2", name: "a", animated: false });
    sevenTv.addEmote({ id: "e3", name: "x".repeat(40), animated: false });
    await addRequestedEmote(core, S, "e1");
    await addRequestedEmote(core, S, "e2");
    await addRequestedEmote(core, S, "e3");
    expect(names()).toEqual(["a_", "cat_face_", "x".repeat(32)].sort());
  });

  test("name collisions (including with Reserved Slots) get a suffix and feedback", async () => {
    const { sevenTv, discord, core, names } = setup();
    discord.seedEmoji(S, { name: "Pog", animated: false });
    sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
    sevenTv.addEmote({ id: "e2", name: "Pog", animated: false });
    const r1 = await addRequestedEmote(core, S, "e1");
    const r2 = await addRequestedEmote(core, S, "e2");
    expect(names()).toEqual(["Pog", "Pog_2", "Pog_3"]);
    expect(r1.feedback.some((f) => f.text.includes("Pog_2"))).toBe(true);
    expect(r2.feedback.some((f) => f.text.includes("Pog_3"))).toBe(true);
    expect((await core.status(S)).problems.some((p) => p.kind === "renamed-with-suffix")).toBe(true);
  });

  test("suffix keeps the name within 32 chars", async () => {
    const { sevenTv, discord, core, names } = setup();
    const long = "y".repeat(32);
    discord.seedEmoji(S, { name: long, animated: false });
    sevenTv.addEmote({ id: "e1", name: long, animated: false });
    await addRequestedEmote(core, S, "e1");
    expect(names()).toContain("y".repeat(30) + "_2");
  });

  test("adding an emote already present does not duplicate it", async () => {
    const { sevenTv, core, names } = setup();
    sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
    await addRequestedEmote(core, S, "e1");
    await addRequestedEmote(core, S, "e1");
    expect(names()).toEqual(["Pog"]);
  });
});

describe("quotas", () => {
  test("animated never falls back into static slots", async () => {
    const { sevenTv, discord, core, names } = setup();
    for (let i = 0; i < 50; i++) discord.seedEmoji(S, { name: `an${i}`, animated: true });
    sevenTv.addEmote({ id: "e1", name: "Dance", animated: true });
    sevenTv.addEmote({ id: "e2", name: "Still", animated: false });
    const r1 = await addRequestedEmote(core, S, "e1");
    const r2 = await addRequestedEmote(core, S, "e2");
    expect(errors(r1).length).toBe(1);
    expect(errors(r2)).toEqual([]);
    expect(names(false)).toEqual(["Still"]);
    expect(names(true).length).toBe(50);
  });

  test("full quota of Reserved + Requested gives a clear error and changes nothing", async () => {
    const { sevenTv, discord, core, names } = setup();
    for (let i = 0; i < 49; i++) discord.seedEmoji(S, { name: `hand${i}`, animated: false });
    sevenTv.addEmote({ id: "e1", name: "One", animated: false });
    sevenTv.addEmote({ id: "e2", name: "Two", animated: false });
    await addRequestedEmote(core, S, "e1");
    const r = await addRequestedEmote(core, S, "e2");
    expect(errors(r).length).toBe(1);
    expect(names()).not.toContain("Two");
    expect(names()).toContain("One");
    expect(names().length).toBe(50);
  });

  test("status reports used/free per quota and tier", async () => {
    const { sevenTv, discord, core } = setup();
    discord.seedEmoji(S, { name: "hand", animated: false });
    sevenTv.addEmote({ id: "e1", name: "One", animated: false });
    await addRequestedEmote(core, S, "e1");
    const st = await core.status(S);
    expect(st.quotas.static).toEqual({
      used: 2,
      free: 48,
      byTier: { reserved: 1, requested: 1, source: 0, trending: 0 },
    });
    expect(st.quotas.animated.free).toBe(50);
  });
});

describe("Displacement by Precedence", () => {
  async function fullQuotaWithLowerTiers() {
    const ctx = setup();
    const { discord, store, sevenTv } = ctx;
    const state = await store.load(S);
    // 48 hand emojis (Reserved), 1 Source Set emote, 1 Trending Fill emote.
    for (let i = 0; i < 48; i++) discord.seedEmoji(S, { name: `hand${i}`, animated: false });
    const src = discord.seedEmoji(S, { name: "srcEmote", animated: false });
    const trend = discord.seedEmoji(S, { name: "trendEmote", animated: false });
    state.addManagedEmote(new ManagedEmote(src.id, "s1", "source", "static"));
    state.addManagedEmote(new ManagedEmote(trend.id, "t1", "trending", "static"));
    await store.save(S, state);
    for (const id of ["a", "b", "c"]) sevenTv.addEmote({ id, name: `new${id}`, animated: false });
    return ctx;
  }

  test("a Requested Emote displaces Trending Fill first, then Source Set, then errors; Reserved untouched", async () => {
    const { core, names } = await fullQuotaWithLowerTiers();
    const hand = names().filter((n) => n.startsWith("hand"));

    const r1 = await addRequestedEmote(core, S, "a");
    expect(errors(r1)).toEqual([]);
    expect(names()).not.toContain("trendEmote");
    expect(names()).toContain("srcEmote");
    expect(r1.feedback.some((f) => f.level === "warning")).toBe(true);

    await addRequestedEmote(core, S, "b");
    expect(names()).not.toContain("srcEmote");

    const r3 = await addRequestedEmote(core, S, "c");
    expect(errors(r3).length).toBe(1);
    expect(names()).toEqual(expect.arrayContaining([...hand, "newa", "newb"]));
    expect(names().length).toBe(50);
  });

  test("lower-tier emotes in the other quota are never displaced", async () => {
    const { core, sevenTv, names } = await fullQuotaWithLowerTiers();
    sevenTv.addEmote({ id: "anim", name: "anim", animated: true });
    await addRequestedEmote(core, S, "anim");
    expect(names()).toContain("srcEmote");
    expect(names()).toContain("trendEmote");
  });
});

describe.each([false, true])("quota edge cases (animated: %p)", (animated) => {
  const label = animated ? "animated" : "static";
  const other = !animated;

  test(`the last free ${label} slot takes a Requested Emote without a Displacement`, async () => {
    const { discord, store, sevenTv, core, names } = setup();
    const state = await store.load(S);
    const trend = discord.seedEmoji(S, { name: "trendEmote", animated });
    state.addManagedEmote(new ManagedEmote(trend.id, "t1", "trending", animated ? "animated" : "static"));
    await store.save(S, state);
    for (let i = 0; i < 48; i++) discord.seedEmoji(S, { name: `hand${i}`, animated });
    sevenTv.addEmote({ id: "e1", name: "Fresh", animated });
    const r = await addRequestedEmote(core, S, "e1");
    expect(errors(r)).toEqual([]);
    expect(r.feedback.some((f) => f.level === "warning")).toBe(false);
    expect(names(animated)).toContain("trendEmote");
    expect(names(animated)).toContain("Fresh");
    expect(names(animated)).toHaveLength(50);
  });

  test(`a full ${label} quota displaces within it only, and refuses when only Reserved Slots are left`, async () => {
    const { discord, store, sevenTv, core, names } = setup();
    const state = await store.load(S);
    const trend = discord.seedEmoji(S, { name: "trendEmote", animated });
    state.addManagedEmote(new ManagedEmote(trend.id, "t1", "trending", animated ? "animated" : "static"));
    await store.save(S, state);
    for (let i = 0; i < 49; i++) discord.seedEmoji(S, { name: `hand${i}`, animated });
    const lowerElsewhere = discord.seedEmoji(S, { name: "otherQuota", animated: other });
    const st = await store.load(S);
    st.addManagedEmote(new ManagedEmote(lowerElsewhere.id, "t2", "trending", other ? "animated" : "static"));
    await store.save(S, st);
    sevenTv.addEmote({ id: "a", name: "newa", animated });
    sevenTv.addEmote({ id: "b", name: "newb", animated });

    const r1 = await addRequestedEmote(core, S, "a");
    expect(errors(r1)).toEqual([]);
    expect(r1.feedback.some((f) => f.level === "warning")).toBe(true);
    expect(names(animated)).not.toContain("trendEmote");
    expect(names(other)).toContain("otherQuota");

    const r2 = await addRequestedEmote(core, S, "b");
    expect(errors(r2)).toHaveLength(1);
    expect(names(animated)).toHaveLength(50);
  });
});

describe("remove", () => {
  test("removes a Managed Emote", async () => {
    const { sevenTv, core, names } = setup();
    sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
    await addRequestedEmote(core, S, "e1");
    const r = await core.removeEmote(S, "Pog");
    expect(errors(r)).toEqual([]);
    expect(names()).toEqual([]);
    expect((await core.status(S)).quotas.static.byTier.requested).toBe(0);
  });

  test("refuses Reserved Slots", async () => {
    const { discord, core, names } = setup();
    discord.seedEmoji(S, { name: "hand", animated: false });
    const r = await core.removeEmote(S, "hand");
    expect(errors(r).length).toBe(1);
    expect(names()).toEqual(["hand"]);
  });

  test("unknown name gives an error", async () => {
    const { core } = setup();
    const r = await core.removeEmote(S, "ghost");
    expect(errors(r).length).toBe(1);
  });
});

describe("static and animated pools", () => {
  test("a full static pool does not block animated emotes and status counts them apart", async () => {
    const { discord, sevenTv, core } = setup(); // 50 static + 50 animated
    for (let i = 0; i < 50; i++) discord.seedEmoji(S, { name: `hand${i}`, animated: false });
    sevenTv.addEmote({ id: "a1", name: "jam", animated: true });
    const r = await addRequestedEmote(core, S, "a1");
    expect(errors(r)).toEqual([]);
    const st = await core.status(S);
    expect(st.quotas.static).toMatchObject({ used: 50, free: 0 });
    expect(st.quotas.animated).toMatchObject({ used: 1, free: 49 });
  });
});

describe("status write queue", () => {
  test("reports pending writes and rate-limit retry time from the Discord port", async () => {
    const { discord, core } = setup();
    expect((await core.status(S)).writeQueue).toEqual({ pending: 0, retryingAt: null });
    discord.setQueueProgress(S, { pending: 3, retryingAt: 1234 });
    expect((await core.status(S)).writeQueue).toEqual({ pending: 3, retryingAt: 1234 });
  });
});
