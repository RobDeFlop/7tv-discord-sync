import { describe, expect, spyOn, test } from "bun:test";
import {
  ConfigureLogChannelCommand,
  SetTrendingCommand,
  SyncCore,
  UnlinkSourceSetCommand,
} from "./index.ts";
import { RateLimitError } from "../ports/index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore } from "../testing/fakes.ts";

const S = "server-1";
const userLink = (id: string) => `https://7tv.app/users/${id}`;

function setup() {
  const discord = new FakeDiscord();
  discord.addServer(S, { boostLevel: 0 });
  const sevenTv = new FakeSevenTv();
  const store = new FakeStore();
  const core = new SyncCore(sevenTv, discord, store);
  sevenTv.addUser({ id: "u1", username: "streamer", activeSetId: "setA" });
  const emotes = (ids: string[]) => {
    for (const id of ids)
      sevenTv.addEmote({ id, name: id.toUpperCase().repeat(2), animated: false });
  };
  return { discord, sevenTv, store, core, emotes };
}

describe("Trending Fill", () => {
  test("looks up the slot limits once per reconcile, not once per candidate", async () => {
    const { discord, sevenTv, core, emotes } = setup();
    emotes(["a", "b", "c", "d", "e"]);
    sevenTv.setTrending("week", ["a", "b", "c", "d", "e"]);
    await core.reconcile(S);
    const before = discord.quotaLookups;
    await core.apply(S, new SetTrendingCommand(true));
    expect(discord.quotaLookups - before).toBe(1);
  });
});

describe("Manage Expressions permission", () => {
  test("reconcile reports a missing permission up front, even when nothing needs writing", async () => {
    const { discord, core } = setup();
    discord.revokeManageExpressions(S);
    const r = await core.reconcile(S);
    expect(
      r.feedback
        .filter((f) => f.level === "error")
        .map((f) => f.text.includes("Manage Expressions")),
    ).toEqual([true]);
  });

  test("reconcile attempts no writes without the permission", async () => {
    const { discord, sevenTv, core, emotes } = setup();
    emotes(["a"]);
    sevenTv.setEmotes("setA", "Main", ["a"]);
    discord.revokeManageExpressions(S);
    const r = await core.linkSourceSet(S, userLink("u1"));
    expect(r.feedback.filter((f) => f.level === "error")).toHaveLength(1);
    expect(discord.emojis(S)).toEqual([]);
  });

  test("every Command checks permissions before loading state or writing to Discord", async () => {
    const { discord, core, store, emotes } = setup();
    emotes(["a"]);
    const preview = await core.prepareEmoteAdd(S, "https://7tv.app/emotes/a");
    if (preview.kind === "refused" || preview.kind === "not-importable")
      throw new Error("Expected an importable preview");
    discord.revokeManageExpressions(S);
    const load = spyOn(store, "load");
    const operations = [
      () => core.linkSourceSet(S, userLink("u1")),
      () => core.apply(S, new UnlinkSourceSetCommand(false)),
      () => core.apply(S, new SetTrendingCommand(true)),
      () => core.apply(S, new ConfigureLogChannelCommand("log")),
      () => core.addEmote(S, preview),
      () => core.removeEmote(S, "AA"),
    ];
    try {
      for (const run of operations) {
        expect((await run()).feedback[0]?.text).toContain(
          "missing the Manage Expressions permission",
        );
      }
      expect(load).not.toHaveBeenCalled();
      expect(await store.listServers()).toEqual([]);
      expect(discord.emojis(S)).toEqual([]);
    } finally {
      load.mockRestore();
    }
  });

  test("/status shows whether the permission is missing", async () => {
    const { discord, core } = setup();
    expect((await core.status(S)).manageExpressions).toBe(true);
    discord.revokeManageExpressions(S);
    expect((await core.status(S)).manageExpressions).toBe(false);
  });
});

describe("state survives unexpected errors", () => {
  test("emojis created before a failing write stay Managed, not Reserved", async () => {
    const { discord, sevenTv, core, emotes } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b", "c"]);
    discord.failCreatesAfter(S, 2, new Error("boom"));
    await expect(core.linkSourceSet(S, userLink("u1"))).rejects.toThrow("boom");

    const status = await core.status(S);
    expect(status.quotas.static.byTier).toMatchObject({ source: 2, reserved: 0 });
  });

  test("a partial failure keeps written emojis Managed and the next sync finishes the rest", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b", "c"]);
    discord.failCreatesAfter(S, 2, new Error("boom"));
    await expect(core.linkSourceSet(S, userLink("u1"))).rejects.toThrow("boom");
    const written = (await store.load(S)).managedEmotes.map((m) => m.sevenTvEmoteId).sort();
    expect(written).toEqual(["a", "b"]);

    discord.allowCreates(S);
    const result = await core.reconcile(S);
    expect(result.changes).toEqual([
      expect.objectContaining({ type: "created", sevenTvEmoteId: "c" }),
    ]);
    expect(
      discord
        .emojis(S)
        .map((e) => e.name)
        .sort(),
    ).toEqual(["AA", "BB", "CC"]);
    expect((await store.load(S)).managedEmotes).toHaveLength(3);
  });

  test("a sync killed after some uploads creates no duplicates next time", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b", "c"]);
    const create = discord.createEmoji.bind(discord);
    const killed = spyOn(discord, "createEmoji").mockImplementation(async (server, emoji) => {
      if (discord.emojis(server).length < 2) return create(server, emoji);
      // No save works from here on, as if the process died before the third upload.
      store.failSavesAfter(0, new Error("killed"));
      throw new Error("killed");
    });
    await expect(core.linkSourceSet(S, userLink("u1"))).rejects.toThrow("killed");

    killed.mockRestore();
    store.allowSaves();
    await core.reconcile(S);
    expect(discord.emojis(S).map((e) => e.name)).toEqual(["AA", "BB", "CC"]);
  });

  test("a save failing partway stops the writes and the next sync creates no duplicates", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b", "c"]);
    // The link and the first upload save; the second upload's save fails once.
    store.failSavesAfter(2, new Error("save failed"), 1);
    await expect(core.linkSourceSet(S, userLink("u1"))).rejects.toThrow("save failed");
    expect(discord.emojis(S).map((e) => e.name)).toEqual(["AA", "BB"]);

    await core.reconcile(S);
    expect(discord.emojis(S).map((e) => e.name)).toEqual(["AA", "BB", "CC"]);
  });

  test("a rate-limited unlink-and-delete is finished by the next sync", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a", "b", "c"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b", "c"]);
    await core.linkSourceSet(S, userLink("u1"));
    discord.failDeletesAfter(S, 2, new RateLimitError(20));
    const interrupted = await core.apply(S, new UnlinkSourceSetCommand(false));
    expect(discord.emojis(S)).toHaveLength(1);
    expect(interrupted.feedback.at(-1)?.text).toContain("You do not need to retry.");

    discord.failDeletesAfter(S, Infinity, new Error("unused"));
    // Joins the recovery sync the rate limit queued.
    await core.reconcile(S);
    expect(discord.emojis(S)).toEqual([]);
    expect((await store.load(S)).managedEmotes).toEqual([]);
  });

  test("Trending Fill persists Managed Emotes created before an upload fails", async () => {
    const { discord, sevenTv, core, emotes } = setup();
    emotes(["a", "b"]);
    sevenTv.setTrending("week", ["a", "b"]);
    discord.failCreatesAfter(S, 1, new Error("upload failed"));
    await expect(core.apply(S, new SetTrendingCommand(true))).rejects.toThrow("upload failed");
    expect((await core.status(S)).quotas.static.byTier).toMatchObject({ trending: 1, reserved: 0 });
  });

  test("unlink persists successful deletes before a later delete fails", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a", "b"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b"]);
    await core.linkSourceSet(S, userLink("u1"));
    discord.failDeletesAfter(S, 1, new Error("delete failed"));
    await expect(core.apply(S, new UnlinkSourceSetCommand(false))).rejects.toThrow("delete failed");
    expect((await store.load(S)).toSnapshot()).toMatchObject({
      linkedUserId: null,
      managedEmotes: [expect.objectContaining({ sevenTvEmoteId: "b", tier: "source" })],
    });
  });

  test("remove persists ownership sync even when the Discord delete fails", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a", "b"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b"]);
    await core.linkSourceSet(S, userLink("u1"));
    const departed = discord.emojis(S).find((emoji) => emoji.name === "BB");
    if (!departed) throw new Error("Expected a second Managed Emote");
    discord.removeEmojiByHand(S, departed.id);
    const reserved = discord.seedEmoji(S, { name: "admin", animated: false });
    discord.failDeletesAfter(S, 0, new Error("delete failed"));
    await expect(core.removeEmote(S, "AA")).rejects.toThrow("delete failed");
    expect((await store.load(S)).toSnapshot()).toMatchObject({
      managedEmotes: [expect.objectContaining({ sevenTvEmoteId: "a", tier: "source" })],
      reservedSlots: [expect.objectContaining({ discordEmojiId: reserved.id })],
    });
  });

  test("configure log channel persists ownership without reclassifying Managed Emotes", async () => {
    const { discord, sevenTv, store, core, emotes } = setup();
    emotes(["a"]);
    sevenTv.setEmotes("setA", "Main", ["a"]);
    await core.linkSourceSet(S, userLink("u1"));
    const reserved = discord.seedEmoji(S, { name: "admin", animated: false });
    await core.apply(S, new ConfigureLogChannelCommand("log"));
    expect((await store.load(S)).toSnapshot()).toMatchObject({
      logChannelId: "log",
      managedEmotes: [expect.objectContaining({ sevenTvEmoteId: "a", tier: "source" })],
      reservedSlots: [expect.objectContaining({ discordEmojiId: reserved.id })],
    });
  });

  test("a failing Discord call mid-reconcile keeps what was already applied", async () => {
    const { discord, sevenTv, core, emotes } = setup();
    emotes(["a"]);
    sevenTv.setEmotes("setA", "Main", ["a"]);
    await core.linkSourceSet(S, userLink("u1"));
    emotes(["b"]);
    sevenTv.setEmotes("setA", "Main", ["a", "b"]);
    discord.failCreatesAfter(S, 0, new Error("down"));
    await expect(core.reconcile(S)).rejects.toThrow("down");
    expect((await core.status(S)).quotas.static.byTier).toMatchObject({ source: 1, reserved: 0 });
  });
});
