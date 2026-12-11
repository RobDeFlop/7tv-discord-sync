import { describe, expect, test } from "bun:test";
import { SetTrendingCommand, SyncCore } from "./index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore } from "../testing/fakes.ts";
import { addRequestedEmote } from "../testing/requested-emotes.ts";

const S = "server-1";

function setup() {
  const discord = new FakeDiscord();
  discord.addServer(S, { boostLevel: 0 }); // 50 static + 50 animated
  const sevenTv = new FakeSevenTv();
  const core = new SyncCore(sevenTv, discord, new FakeStore());
  sevenTv.addUser({ id: "u1", username: "streamer", activeSetId: "setA" });
  const emotes = (ids: string[], animated = false) => {
    for (const id of ids) sevenTv.addEmote({ id, name: id.toUpperCase().repeat(2), animated });
  };
  const names = (animated?: boolean) =>
    discord
      .emojis(S)
      .filter((e) => animated === undefined || e.animated === animated)
      .map((e) => e.name)
      .sort();
  /** Fill a quota with hand-made emojis until `free` slots remain. */
  const fillByHand = (animated: boolean, free: number) => {
    const have = discord.emojis(S).filter((e) => e.animated === animated).length;
    for (let i = have; i < 50 - free; i++)
      discord.seedEmoji(S, { name: `hand${animated ? "a" : "s"}${i}`, animated });
  };
  return { discord, sevenTv, core, emotes, names, fillByHand };
}

const errors = (r: { feedback: { level: string; text: string }[] }) =>
  r.feedback.filter((f) => f.level === "error");

describe("Trending Fill", () => {
  test("turning it on fills free slots from the weekly trending list, in order", async () => {
    const { sevenTv, core, emotes, names, fillByHand } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setTrending("week", ["a", "b", "c"]);
    fillByHand(false, 2);
    const r = await core.apply(S, new SetTrendingCommand(true));
    expect(errors(r)).toEqual([]);
    expect(names(false).filter((n) => !n.startsWith("hand"))).toEqual(["AA", "BB"]);
    const st = await core.status(S);
    expect(st.trending).toEqual({ enabled: true, period: "week" });
    expect(st.quotas.static.byTier.trending).toBe(2);
  });

  test("uses the chosen period and remembers it", async () => {
    const { sevenTv, core, emotes, names } = setup();
    emotes(["a", "m"]);
    sevenTv.setTrending("week", ["a"]);
    sevenTv.setTrending("month", ["m"]);
    await core.apply(S, new SetTrendingCommand(true, "month"));
    expect(names()).toEqual(["MM"]);
    expect((await core.status(S)).trending.period).toBe("month");
  });

  test("keeps static and animated quotas separate and does not filter by animated", async () => {
    const { sevenTv, core, emotes, names, fillByHand } = setup();
    emotes(["a", "b"]);
    emotes(["x", "y"], true);
    sevenTv.setTrending("week", ["a", "x", "b", "y"]);
    fillByHand(false, 1); // one static slot
    fillByHand(true, 2); // two animated slots
    await core.apply(S, new SetTrendingCommand(true));
    const added = (animated: boolean) => names(animated).filter((n) => !n.startsWith("hand"));
    expect(added(false)).toEqual(["AA"]);
    expect(added(true)).toEqual(["XX", "YY"]);
  });

  test("never displaces anything when quotas are full", async () => {
    const { sevenTv, core, emotes, names, fillByHand } = setup();
    emotes(["a", "b"]);
    sevenTv.setTrending("week", ["a", "b"]);
    fillByHand(false, 0);
    const before = names();
    await core.apply(S, new SetTrendingCommand(true));
    expect(names()).toEqual(before);
  });

  test("Source Set and Requested Emotes displace Trending Fill, never the reverse", async () => {
    const { sevenTv, core, emotes, names, fillByHand } = setup();
    emotes(["t1", "t2", "s1", "r1"]);
    sevenTv.setTrending("week", ["t1", "t2"]);
    sevenTv.setEmotes("setA", "Main", ["s1"]);
    fillByHand(false, 2);
    await core.apply(S, new SetTrendingCommand(true));
    expect((await core.status(S)).quotas.static.byTier.trending).toBe(2);

    await core.linkSourceSet(S, "https://7tv.app/users/u1");
    let st = await core.status(S);
    expect(st.quotas.static.byTier).toMatchObject({ source: 1, trending: 1 });

    await addRequestedEmote(core, S, "r1");
    st = await core.status(S);
    expect(st.quotas.static.byTier).toMatchObject({ requested: 1, source: 1, trending: 0 });

    await core.reconcile(S); // trending must not take anything back
    expect(names().filter((n) => !n.startsWith("hand"))).toEqual(["R1R1", "S1S1"]);
  });

  test("an emote already managed at a higher tier is not added again", async () => {
    const { sevenTv, core, emotes, names } = setup();
    emotes(["a", "b"]);
    sevenTv.setEmotes("setA", "Main", ["a"]);
    sevenTv.setTrending("week", ["a", "b"]);
    await core.linkSourceSet(S, "https://7tv.app/users/u1");
    await core.apply(S, new SetTrendingCommand(true));
    expect(names()).toEqual(["AA", "BB"]);
    expect((await core.status(S)).quotas.static.byTier).toMatchObject({ source: 1, trending: 1 });
  });

  test("turning it off removes every Trending Fill emote and nothing else", async () => {
    const { sevenTv, core, emotes, names } = setup();
    emotes(["a", "b", "t"]);
    sevenTv.setEmotes("setA", "Main", ["a"]);
    sevenTv.setTrending("week", ["t", "b"]);
    await core.linkSourceSet(S, "https://7tv.app/users/u1");
    await core.apply(S, new SetTrendingCommand(true));
    expect(names()).toEqual(["AA", "BB", "TT"]);
    const r = await core.apply(S, new SetTrendingCommand(false));
    expect(names()).toEqual(["AA"]);
    expect(
      r.changes.filter((c) => c.type === "deleted" && c.reason === "trending-off"),
    ).toHaveLength(2);
    expect((await core.status(S)).trending.enabled).toBe(false);
  });

  test("a sync replaces emotes that left the list, even on a full Server", async () => {
    const { sevenTv, core, emotes, names, fillByHand } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setTrending("week", ["a", "b"]);
    sevenTv.setTrending("day", ["c", "b"]);
    fillByHand(false, 2);
    await core.apply(S, new SetTrendingCommand(true));
    const result = await core.apply(S, new SetTrendingCommand(true, "day"));
    expect(errors(result)).toEqual([]);
    expect(names(false).filter((n) => !n.startsWith("hand"))).toEqual(["BB", "CC"]);
    expect(result.changes.filter((change) => change.type === "deleted")).toEqual([
      { type: "deleted", name: "AA", reason: "removed" },
    ]);
  });

  test("replacing the list leaves Reserved Slots, Requested and Source Set emotes", async () => {
    const { discord, sevenTv, core, emotes, names } = setup();
    emotes(["a", "r", "s", "t"]);
    discord.seedEmoji(S, { name: "hand", animated: false });
    sevenTv.setEmotes("setA", "Main", ["s"]);
    sevenTv.setTrending("week", ["a"]);
    sevenTv.setTrending("day", ["t"]);
    await core.linkSourceSet(S, "https://7tv.app/users/u1");
    await addRequestedEmote(core, S, "r");
    await core.apply(S, new SetTrendingCommand(true));
    await core.apply(S, new SetTrendingCommand(true, "day"));
    expect(names()).toEqual(["RR", "SS", "TT", "hand"]);
  });

  test("a failed fetch removes nothing", async () => {
    const { sevenTv, core, emotes, names } = setup();
    emotes(["a"]);
    sevenTv.setTrending("week", ["a"]);
    await core.apply(S, new SetTrendingCommand(true));
    sevenTv.getTrending = async () => {
      throw new Error("7TV is down");
    };
    await expect(core.reconcile(S)).rejects.toThrow("7TV is down");
    expect(names()).toEqual(["AA"]);
  });

  test("an empty list removes nothing and warns", async () => {
    const { sevenTv, core, emotes, names } = setup();
    emotes(["a"]);
    sevenTv.setTrending("week", ["a"]);
    await core.apply(S, new SetTrendingCommand(true));
    sevenTv.setTrending("week", []);
    const result = await core.reconcile(S);
    expect(names()).toEqual(["AA"]);
    expect(result.feedback.some((f) => f.level === "warning")).toBe(true);
  });
});
