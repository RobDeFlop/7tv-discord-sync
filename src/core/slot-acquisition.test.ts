import { describe, expect, test } from "bun:test";
import { DisplacementError, ManagedEmote, ServerState } from "../domain/index.ts";
import { DiscordPort, RateLimitError } from "../ports/index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore } from "../testing/fakes.ts";
import { SlotAcquisition } from "./slot-acquisition.ts";
import { SyncedServer } from "./synced-server.ts";
import { SyncReport } from "./sync-report.ts";

const S = "server-1";
const emote = { id: "incoming", name: "Incoming", animated: false };

interface Seed {
  reservedName?: string;
  reservedAnimated?: number;
}

function setup(reserved: number, withVictim = false, seed: Seed = {}) {
  const { reservedName, reservedAnimated = 0 } = seed;
  const discord = new FakeDiscord();
  discord.addServer(S);
  const sevenTv = new FakeSevenTv();
  sevenTv.addEmote(emote);
  for (let i = 0; i < reserved; i++) {
    discord.seedEmoji(S, {
      name: i === 0 && reservedName !== undefined ? reservedName : `hand${i}`,
      animated: false,
    });
  }
  for (let i = 0; i < reservedAnimated; i++)
    discord.seedEmoji(S, { name: `moving${i}`, animated: true });
  const state = ServerState.empty();
  if (withVictim) {
    const victim = discord.seedEmoji(S, { name: emote.name, animated: false });
    state.addManagedEmote(new ManagedEmote(victim.id, "victim", "trending", "static"));
  }
  const emojis = discord.emojis(S);
  state.syncOwnership(emojis);
  const store = new FakeStore();
  const synced = new SyncedServer(S, state, emojis, { discord, store });
  const report = new SyncReport();
  const acquisition = new SlotAcquisition(sevenTv);
  const acquire = () => acquisition.acquire(synced, report, { emote, tier: "source" });
  return { discord, sevenTv, store, synced, report, acquisition, acquire };
}

describe("Slot acquisition", () => {
  test("a failed save after a Displacement upload is not reported as a failed upload", async () => {
    const { acquire, store, synced } = setup(49, true);
    store.failSavesAfter(1, new Error("save failed"));
    await expect(acquire()).rejects.toThrow("save failed");
    expect(synced.state.problems).toEqual([]);
  });

  test("an entirely Reserved quota stays untouched and the Source Set candidate is pending", async () => {
    const { acquire, discord, sevenTv } = setup(50);
    const before = discord.emojis(S);
    expect(await acquire()).toEqual({ kind: "pending", quota: "static", fresh: true });
    expect(await acquire()).toEqual({ kind: "pending", quota: "static", fresh: false });
    expect(sevenTv.downloadCount(emote.id)).toBe(0);
    expect(discord.emojis(S)).toEqual(before);
  });

  test("a Source Set emote displaces Trending Fill and can reuse its name", async () => {
    const { acquire, synced, report } = setup(49, true);
    expect(await acquire()).toEqual({ kind: "placed", name: emote.name });
    expect(synced.state.managedEmotes).toMatchObject([
      { sevenTvEmoteId: emote.id, tier: "source" },
    ]);
    expect(report.toResult().changes).toEqual([
      { type: "deleted", name: emote.name, reason: "displaced" },
      {
        type: "created",
        name: emote.name,
        sevenTvEmoteId: emote.id,
        tier: "source",
        animated: false,
      },
    ]);
    expect(synced.state.problems).toEqual([]);
  });

  test("a failed upload leaves the displaced Managed Emote pending", async () => {
    const { acquire, discord, synced } = setup(49, true);
    discord.failCreatesAfter(S, 0, new Error("upload failed"));
    expect(await acquire()).toMatchObject({ kind: "failed", error: expect.any(DisplacementError) });
    expect(synced.state.managedEmotes).toEqual([]);
    expect(synced.state.toSnapshot().problems).toMatchObject([
      { kind: "pending", sevenTvEmoteId: "victim" },
    ]);
  });

  test("a rate limit preserves the victim's pending entry and propagates unchanged", async () => {
    const { acquire, discord, synced } = setup(49, true);
    const limited = new RateLimitError(2000);
    discord.failCreatesAfter(S, 0, limited);
    await expect(acquire()).rejects.toBe(limited);
    expect(synced.state.toSnapshot().problems).toMatchObject([
      { kind: "pending", sevenTvEmoteId: "victim" },
    ]);
  });

  test("a taken name is suffixed with feedback and recorded as a problem", async () => {
    const { acquire, synced, report } = setup(1, false, { reservedName: emote.name });
    expect(await acquire()).toEqual({ kind: "placed", name: "Incoming_2" });
    expect(report.toResult().feedback).toMatchObject([
      { level: "warning", text: expect.stringContaining("Incoming_2") },
    ]);
    expect(synced.state.problems).toMatchObject([
      { kind: "renamed-with-suffix", sevenTvEmoteId: emote.id },
    ]);
  });

  describe("an emote flagged as animated", () => {
    const flagged = { ...emote, animated: true };
    function flaggedSetup(reserved: number, withVictim = false, seed: Seed = {}) {
      const context = setup(reserved, withVictim, seed);
      context.sevenTv.addEmote(flagged);
      const acquireFlagged = () =>
        context.acquisition.acquire(context.synced, context.report, {
          emote: flagged,
          tier: "source",
        });
      return { ...context, acquireFlagged };
    }

    test("with one frame is placed and recorded in the static quota", async () => {
      const { acquireFlagged, sevenTv, synced } = flaggedSetup(0);
      sevenTv.setOneFrame(flagged.id);
      expect(await acquireFlagged()).toMatchObject({ kind: "placed" });
      expect(synced.state.managedEmotes).toMatchObject([{ quota: "static" }]);
    });

    test("with one frame displaces in the full static quota only", async () => {
      const { acquireFlagged, sevenTv, synced, discord } = flaggedSetup(49, true);
      sevenTv.setOneFrame(flagged.id);
      const animated = discord.seedEmoji(S, { name: "moving", animated: true });
      synced.state.addManagedEmote(new ManagedEmote(animated.id, "moving", "trending", "animated"));
      expect(await acquireFlagged()).toMatchObject({ kind: "placed" });
      expect(synced.state.managedEmotes.map((m) => m.sevenTvEmoteId)).toEqual([
        "moving",
        flagged.id,
      ]);
    });

    test("with one frame waits for a static Slot, downloading only once", async () => {
      const { acquireFlagged, sevenTv } = flaggedSetup(50);
      sevenTv.setOneFrame(flagged.id);
      expect(await acquireFlagged()).toMatchObject({ kind: "pending", quota: "static" });
      expect(await acquireFlagged()).toMatchObject({ kind: "pending", quota: "static" });
      expect(sevenTv.downloadCount(flagged.id)).toBe(1);
    });

    test("that really moves is downloaded only once while the animated quota is full", async () => {
      const { acquireFlagged, sevenTv } = flaggedSetup(0, false, { reservedAnimated: 50 });
      expect(await acquireFlagged()).toMatchObject({ kind: "pending", quota: "animated" });
      expect(await acquireFlagged()).toMatchObject({ kind: "pending", quota: "animated" });
      expect(sevenTv.downloadCount(flagged.id)).toBe(1);
    });

    test("is not downloaded when neither quota has a Slot", async () => {
      const { acquireFlagged, sevenTv } = flaggedSetup(50, false, { reservedAnimated: 50 });
      expect(await acquireFlagged()).toMatchObject({ kind: "pending", quota: "animated" });
      expect(sevenTv.downloadCount(flagged.id)).toBe(0);
    });
  });

  test.each(["skipped", "too-large"])(
    "an unusable image (%s) warns once and never displaces",
    async (kind) => {
      const { acquire, sevenTv, discord, synced, report } = setup(49, true);
      if (kind === "skipped") sevenTv.disableDownload(emote.id);
      else sevenTv.setImageSize(emote.id, DiscordPort.EMOJI_MAX_BYTES + 1);
      const before = discord.emojis(S);
      expect(await acquire()).toEqual({ kind: "skipped" });
      expect(await acquire()).toEqual({ kind: "skipped" });
      expect(discord.emojis(S)).toEqual(before);
      expect(synced.state.problems).toMatchObject([{ kind, sevenTvEmoteId: emote.id }]);
      expect(report.toResult().feedback).toHaveLength(1);
    },
  );
});
