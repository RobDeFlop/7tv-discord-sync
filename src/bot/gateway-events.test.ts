import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { RateLimitError } from "../adapters/discord/write-queue.ts";
import { ConfigureLogChannelCommand, SetTrendingCommand, SyncCore } from "../core/index.ts";
import { MAX_CONCURRENT_RECONCILES } from "../core/sync-scheduler.ts";
import type { ServerId } from "../domain/index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore, noOp } from "../testing/fakes.ts";
import { FeedbackRouter } from "./feedback-router.ts";
import { GatewayEvents } from "./gateway-events.ts";
import { logger, Logger, LogLevel } from "../logger.ts";
import { FakeLogChannel, FakeServers } from "../testing/bot-fakes.ts";
import type { SevenTvChange } from "../ports/index.ts";
import { defined } from "../testing/assert.ts";

const A = "server-a";
const B = "server-b";
const HOUR = 3_600_000;

function setup() {
  const discord = new FakeDiscord();
  const sevenTv = new FakeSevenTv();
  const store = new FakeStore();
  const core = new SyncCore(sevenTv, discord, store, (server, operation, error) => {
    logger.write(
      LogLevel.Error,
      `sync_failed operation=${operation} server=${Logger.field(server)} ${Logger.failure(error)}`,
    );
  });
  const log = new FakeLogChannel();
  const servers = new FakeServers();
  servers.ids = [A, B];
  const events = new GatewayEvents(core, new FeedbackRouter(core, log), servers);
  for (const id of [A, B]) discord.addServer(id);
  sevenTv.addUser({ id: "u1", username: "streamer", activeSetId: "setA" });
  sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
  sevenTv.setEmotes("setA", "A", ["e1"]);
  const link = (server: ServerId) => core.linkSourceSet(server, "https://7tv.app/users/u1");
  const names = (server: ServerId) => discord.emojis(server).map((e) => e.name);
  return { discord, sevenTv, store, core, log, servers, events, link, names };
}

describe("server events", () => {
  test("joining a Server registers hand-made emojis as Reserved Slots", async () => {
    const { discord, core, events } = setup();
    discord.seedEmoji(A, { name: "hand", animated: false });
    await events.serverJoined(A);
    expect((await core.status(A)).quotas.static.byTier.reserved).toBe(1);
  });

  test("leaving a Server removes its data", async () => {
    const { store, events, link } = setup();
    await link(A);
    expect(await store.listServers()).toContain(A);
    await events.serverLeft(A);
    expect(await store.listServers()).not.toContain(A);
  });

  test("a hand-deleted emoji is noticed on emoji delete and the Managed Emote comes back", async () => {
    const { discord, events, link, names } = setup();
    await link(A);
    discord.removeEmojiByHand(A, defined(discord.emojis(A)[0]).id);
    await events.emojiChanged(A);
    expect(names(A)).toEqual(["Pog"]);
  });

  test("a failed reconcile logs the Server and operation and keeps the admin feedback distinct", async () => {
    const { core, discord, events, log } = setup();
    await core.apply(A, new ConfigureLogChannelCommand("log"));
    const reconcile = spyOn(discord, "listEmojis").mockRejectedValueOnce(
      new TypeError("private detail"),
    );
    const errors = spyOn(console, "error").mockImplementation(noOp);
    try {
      await events.emojiChanged(A);
      expect(errors.mock.calls).toEqual([
        [
          expect.stringMatching(
            / ERROR sync_failed operation=reconcile server=server-a error=TypeError$/,
          ),
        ],
      ]);
      expect(log.sent[0]?.embeds[0]?.description).toBe("Sync failed. Try /sync again in a moment.");
    } finally {
      reconcile.mockRestore();
      errors.mockRestore();
    }
  });

  test("a boost level change reconciles the Server", async () => {
    const { discord, core, events } = setup();
    await events.serverJoined(A);
    discord.setBoostLevel(A, 1);
    await events.boostChanged(A);
    expect((await core.status(A)).quotas.static.free).toBe(100);
  });

  test("leaving a Server cancels its paused sync", async () => {
    jest.useFakeTimers();
    try {
      const { discord, core, store, events, link } = setup();
      await link(A);
      discord.removeEmojiByHand(A, defined(discord.emojis(A)[0]).id);
      discord.failCreatesAfter(A, 0, new RateLimitError(1_000));
      await events.emojiChanged(A);
      await events.serverLeft(A);
      discord.allowCreates(A);
      jest.advanceTimersByTime(10_000);
      await events.idle();
      expect(await store.listServers()).not.toContain(A);
      expect((await core.status(A)).linkedUserId).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("an unexpected failure is contained, not thrown to the gateway", async () => {
    const { events } = setup();
    await events.serverJoined("unknown-server"); // fake discord throws for unknown servers
  });
});

describe("hourly Trending Fill", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test("a quiet unlinked Server replaces stale emotes at each hour even when full", async () => {
    const { core, discord, events, sevenTv, names } = setup();
    for (let i = 0; i < 50; i++) {
      discord.seedEmoji(A, { name: `animated${i}`, animated: true });
      if (i < 49) discord.seedEmoji(A, { name: `static${i}`, animated: false });
    }
    sevenTv.addEmote({ id: "e2", name: "Kappa", animated: false });
    sevenTv.setTrending("day", ["e1"]);
    await core.apply(A, new SetTrendingCommand(true, "day"));
    events.startTrendingRefresh();
    await events.catchUp();
    const list = spyOn(discord, "listEmojis");
    sevenTv.setTrending("day", ["e2"]);
    jest.advanceTimersByTime(HOUR - 1);
    await events.idle();
    expect(list).not.toHaveBeenCalled();
    expect(names(A)).toContain("Pog");
    jest.advanceTimersByTime(1);
    await events.idle();
    expect(names(A)).toContain("Kappa");
    expect(names(A)).not.toContain("Pog");
    sevenTv.setTrending("day", ["e1"]);
    jest.advanceTimersByTime(HOUR);
    await events.idle();
    expect(names(A)).toContain("Pog");
    expect(names(A)).not.toContain("Kappa");
    expect(list.mock.calls).toEqual([[A], [A]]);
  });

  test("settings take effect without moving the next tick, and disabling cleans up", async () => {
    const { core, discord, events, sevenTv, names } = setup();
    sevenTv.addEmote({ id: "e2", name: "Kappa", animated: false });
    events.startTrendingRefresh();
    for (const period of ["week", "month", "all-time"] as const) {
      jest.advanceTimersByTime(HOUR / 2);
      sevenTv.setTrending(period, ["e2"]);
      await core.apply(A, new SetTrendingCommand(true, period));
      expect(names(A)).toEqual(["Kappa"]);
      sevenTv.setTrending(period, ["e1"]);
      jest.advanceTimersByTime(HOUR / 2);
      await events.idle();
      expect(names(A)).toEqual(["Pog"]);
    }
    await core.apply(A, new SetTrendingCommand(false));
    expect(names(A)).toEqual([]);
    const list = spyOn(discord, "listEmojis");
    jest.advanceTimersByTime(HOUR);
    await events.idle();
    expect(list).not.toHaveBeenCalled();
  });

  test("a failed lookup is logged and the next tick checks membership after lookup", async () => {
    const { core, discord, events, servers, store } = setup();
    for (const server of [A, B]) await core.apply(server, new SetTrendingCommand(true));
    const list = spyOn(discord, "listEmojis");
    const lookup = Promise.withResolvers<ServerId[]>();
    spyOn(store, "listTrendingServers")
      .mockRejectedValueOnce(new TypeError("private"))
      .mockReturnValueOnce(lookup.promise);
    const errors = spyOn(console, "error").mockImplementation(noOp);
    try {
      events.startTrendingRefresh();
      jest.advanceTimersByTime(HOUR);
      await events.idle();
      expect(errors.mock.calls).toEqual([
        [expect.stringContaining("trending_refresh_failed operation=find_targets error=TypeError")],
      ]);
      expect(list).not.toHaveBeenCalled();
      jest.advanceTimersByTime(HOUR);
      servers.ids = [B];
      lookup.resolve([A, B]);
      await events.idle();
      expect(list.mock.calls).toEqual([[B]]);
    } finally {
      errors.mockRestore();
    }
  });

  test("shutdown discards an outstanding lookup and stops future checks", async () => {
    const { events, store, discord } = setup();
    const lookup = Promise.withResolvers<ServerId[]>();
    const scan = spyOn(store, "listTrendingServers").mockReturnValueOnce(lookup.promise);
    const list = spyOn(discord, "listEmojis");
    events.startTrendingRefresh();
    jest.advanceTimersByTime(HOUR);
    events.stopTrendingRefresh();
    lookup.resolve([A]);
    await events.idle();
    jest.advanceTimersByTime(HOUR);
    await events.idle();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
  });

  test.each(["Command", "sync"])("waits for a running %s only on its Server", async (work) => {
    const { core, discord, events, sevenTv, names } = setup();
    for (const server of [A, B]) await core.apply(server, new SetTrendingCommand(true));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const other = Promise.withResolvers<void>();
    const list = spyOn(discord, "listEmojis").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return [];
    });
    const create = discord.createEmoji.bind(discord);
    spyOn(discord, "createEmoji").mockImplementation(async (...args) => {
      const emoji = await create(...args);
      if (args[0] === B) other.resolve();
      return emoji;
    });
    const running =
      work === "Command" ? core.apply(A, new ConfigureLogChannelCommand("log")) : core.reconcile(A);
    await started.promise;
    events.startTrendingRefresh();
    sevenTv.setTrending("week", ["e1"]);
    jest.advanceTimersByTime(HOUR);
    try {
      await other.promise;
      expect(list.mock.calls).toEqual([[A], [B]]);
      expect(names(A)).toEqual([]);
    } finally {
      release.resolve();
      await running;
      await events.idle();
    }
    expect(list.mock.calls).toEqual([[A], [B], [A]]);
    expect(names(A)).toEqual(["Pog"]);
  });

  test.each([1, MAX_CONCURRENT_RECONCILES])(
    "%i paused Servers keep their retry deadline while another refreshes hourly",
    async (count) => {
      const { core, discord, events, sevenTv, names, servers } = setup();
      const paused = [A];
      for (let i = 1; i < count; i++) {
        const server = `paused-${i}`;
        discord.addServer(server);
        paused.push(server);
      }
      servers.ids = [...paused, B];
      for (const server of servers.ids) await core.apply(server, new SetTrendingCommand(true));
      for (const server of paused)
        discord.failCreatesAfter(server, 0, new RateLimitError(1.5 * HOUR));
      sevenTv.addEmote({ id: "e2", name: "Kappa", animated: false });
      sevenTv.setTrending("week", ["e1"]);
      const list = spyOn(discord, "listEmojis");
      events.startTrendingRefresh();
      jest.advanceTimersByTime(HOUR);
      await events.idle();
      expect(names(B)).toEqual(["Pog"]);
      for (const server of paused) {
        expect(names(server)).toEqual([]);
        discord.allowCreates(server);
      }
      sevenTv.setTrending("week", ["e2"]);
      jest.advanceTimersByTime(HOUR);
      await events.idle();
      expect(names(B)).toEqual(["Kappa"]);
      jest.advanceTimersByTime(HOUR / 2 - 1);
      await events.idle();
      for (const server of paused) expect(names(server)).toEqual([]);
      jest.advanceTimersByTime(1);
      await events.idle();
      for (const server of servers.ids) {
        expect(names(server)).toEqual(["Kappa"]);
        expect(list.mock.calls.filter(([id]) => id === server)).toHaveLength(2);
      }
    },
  );
});

describe("7TV changes", () => {
  /** A mirrors u1's setA, B mirrors u2's setB. `synced` lists the Servers a change reconciled. */
  async function twoSources() {
    const context = setup();
    const { discord, sevenTv, events, link, core } = context;
    sevenTv.addUser({ id: "u2", username: "other", activeSetId: "setB" });
    sevenTv.setEmotes("setB", "B", []);
    await link(A);
    await core.linkSourceSet(B, "https://7tv.app/users/u2");
    const list = spyOn(discord, "listEmojis");
    const synced = async (change: SevenTvChange) => {
      list.mockClear();
      await events.sevenTvChanged(change);
      return list.mock.calls.map(([server]) => server).sort();
    };
    return { ...context, synced };
  }

  test("a set change reconciles only the Servers that mirror that set", async () => {
    const { synced } = await twoSources();
    expect(await synced({ type: "set-changed", setId: "setA" })).toEqual([A]);
    expect(await synced({ type: "set-changed", setId: "setB" })).toEqual([B]);
    expect(await synced({ type: "set-changed", setId: "unused" })).toEqual([]);
  });

  test("a Server whose active set is not yet known is not missed", async () => {
    const { store, events, names } = setup();
    const state = await store.load(A);
    state.linkUser("u1");
    await store.save(A, state);
    await events.sevenTvChanged({ type: "set-changed", setId: "setA" });
    expect(names(A)).toEqual(["Pog"]);
  });

  test("after a switch whose sync failed, a change of the new set still reconciles", async () => {
    const { sevenTv, synced } = await twoSources();
    sevenTv.setEmotes("setC", "C", []);
    sevenTv.setActiveSet("u1", "setC");
    const lookup = spyOn(sevenTv, "getUser").mockRejectedValueOnce(new Error("7TV is down"));
    const errors = spyOn(console, "error").mockImplementation(noOp);
    try {
      expect(await synced({ type: "active-set-switched", userId: "u1" })).toEqual([A]);
      expect(await synced({ type: "set-changed", setId: "setC" })).toEqual([A]);
    } finally {
      lookup.mockRestore();
      errors.mockRestore();
    }
  });

  test("after a failed set lookup, the Server still reconciles on any set change", async () => {
    const { sevenTv, synced } = await twoSources();
    sevenTv.setEmotes("setC", "C", []);
    sevenTv.setActiveSet("u1", "setC");
    const lookup = spyOn(sevenTv, "getSet").mockRejectedValueOnce(new Error("7TV is down"));
    const errors = spyOn(console, "error").mockImplementation(noOp);
    try {
      expect(await synced({ type: "active-set-switched", userId: "u1" })).toEqual([A]);
      // setC was never looked up, so 7TV reports no change of it.
      expect(await synced({ type: "set-changed", setId: "setB" })).toEqual([A, B]);
    } finally {
      lookup.mockRestore();
      errors.mockRestore();
    }
  });

  test("a set change does not swallow an active set switch waiting for the same scan", async () => {
    const { sevenTv, events, names } = await twoSources();
    sevenTv.addEmote({ id: "e3", name: "Sadge", animated: false });
    sevenTv.setEmotes("setC", "C", ["e3"]);
    sevenTv.setActiveSet("u1", "setC");
    events.listenToSevenTv(sevenTv);
    sevenTv.emit({ type: "active-set-switched", userId: "u1" });
    sevenTv.emit({ type: "set-changed", setId: "setB" });
    await events.idle();
    expect(names(A)).toEqual(["Sadge"]);
  });

  test("a Source Set change reconciles the Server that mirrors it", async () => {
    const { sevenTv, events, link, names } = setup();
    await link(A);
    sevenTv.addEmote({ id: "e2", name: "Kappa", animated: false });
    sevenTv.setEmotes("setA", "A", ["e1", "e2"]);
    await events.sevenTvChanged({ type: "set-changed", setId: "setA" });
    expect(names(A).sort()).toEqual(["Kappa", "Pog"]);
  });

  test("an active set switch reconciles only Servers linked to that user", async () => {
    const { discord, sevenTv, events, link, names } = setup();
    await link(A);
    sevenTv.addEmote({ id: "e3", name: "Sadge", animated: false });
    sevenTv.setEmotes("setB", "B", ["e3"]);
    sevenTv.setActiveSet("u1", "setB");
    await events.sevenTvChanged({ type: "active-set-switched", userId: "other-user" });
    expect(names(A)).toEqual(["Pog"]);
    await events.sevenTvChanged({ type: "active-set-switched", userId: "u1" });
    expect(names(A)).toEqual(["Sadge"]);
    expect(discord.emojis(B)).toEqual([]);
  });

  test("a burst during a target scan coalesces into one follow-up scan", async () => {
    const { events, link, sevenTv, store } = setup();
    await link(A);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const listServers = store.listServers.bind(store);
    const list = spyOn(store, "listServers").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return listServers();
    });
    const unsubscribe = events.listenToSevenTv(sevenTv);
    try {
      sevenTv.emit({ type: "set-changed", setId: "setA" });
      await started.promise;
      for (let i = 0; i < 20; i++) sevenTv.emit({ type: "active-set-switched", userId: "u1" });
      expect(list).toHaveBeenCalledTimes(1);
      release.resolve();
      await events.idle();
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await events.idle();
      unsubscribe();
      list.mockRestore();
    }
  });

  test("subscribes to the 7TV port and reconciles on its events", async () => {
    const { sevenTv, events, link, names } = setup();
    await link(A);
    events.listenToSevenTv(sevenTv);
    sevenTv.addEmote({ id: "e2", name: "Kappa", animated: false });
    sevenTv.setEmotes("setA", "A", ["e1", "e2"]);
    sevenTv.emit({ type: "set-changed", setId: "setA" });
    await events.idle();
    expect(names(A).sort()).toEqual(["Kappa", "Pog"]);
  });
});

describe("catch-up", () => {
  test("reconciles every Server the bot is in, and drops data of Servers it left while offline", async () => {
    const { discord, store, core, servers, events, link, names } = setup();
    await link(A);
    await link(B);
    discord.removeEmojiByHand(A, defined(discord.emojis(A)[0]).id);
    servers.ids = [A]; // B was left while the bot was offline
    await events.catchUp();
    expect(names(A)).toEqual(["Pog"]);
    expect(await store.listServers()).not.toContain(B);
    void core;
  });

  test("a setting already in progress cannot enqueue sync after the bot leaves", async () => {
    const { core, discord, events, sevenTv, store } = setup();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const resolveLink = sevenTv.resolveUserLink.bind(sevenTv);
    const resolve = spyOn(sevenTv, "resolveUserLink").mockImplementationOnce(async (link) => {
      started.resolve();
      await release.promise;
      return resolveLink(link);
    });
    const setting = core.linkSourceSet(A, "https://7tv.app/users/u1");
    try {
      await started.promise;
      const removed = events.serverLeft(A);
      release.resolve();
      expect((await setting).feedback[0]?.text).toContain("cancelled");
      await removed;
      await events.idle();
      expect(await store.listServers()).not.toContain(A);
      expect(discord.emojis(A)).toEqual([]);
    } finally {
      release.resolve();
      await setting;
      resolve.mockRestore();
    }
  });

  test("a failing Server does not stop the others", async () => {
    const { servers, events, link, names, discord } = setup();
    await link(A);
    discord.removeEmojiByHand(A, defined(discord.emojis(A)[0]).id);
    servers.ids = ["unknown-server", A];
    await events.catchUp();
    expect(names(A)).toEqual(["Pog"]);
  });
});

describe("feedback routing", () => {
  test("a silent automatic follow-up does not erase the last meaningful summary", async () => {
    const { core, events, link } = setup();
    await link(A);
    expect((await core.status(A)).lastSync?.changeCount).toBe(1);
    await events.emojiChanged(A);
    expect((await core.status(A)).lastSync?.changeCount).toBe(1);
  });

  test("automatic sync feedback goes to the log channel when one is set", async () => {
    const { discord, core, log, events } = setup();
    await core.apply(A, new ConfigureLogChannelCommand("chan-1"));
    discord.revokeManageExpressions(A);
    discord.seedEmoji(A, { name: "x", animated: false });
    await core.linkSourceSet(A, "https://7tv.app/users/u1"); // no permission, feedback ignored here
    expect(log.sent).toEqual([]);
    await events.emojiChanged(A);
    expect(log.sent).toHaveLength(1);
    expect(defined(log.sent[0]).channelId).toBe("chan-1");
    expect(defined(log.sent[0]).embeds).toEqual([
      {
        color: 0xed4245,
        title: "❌ Couldn't complete that",
        description: expect.stringContaining("Manage Expressions"),
        footer: { text: "7TV Discord Sync" },
        timestamp: expect.any(String),
      },
    ]);
  });

  test("without a log channel nothing is sent", async () => {
    const { discord, log, events, link } = setup();
    await link(A);
    discord.revokeManageExpressions(A);
    discord.removeEmojiByHand(A, defined(discord.emojis(A)[0]).id);
    await events.emojiChanged(A);
    expect(log.sent).toEqual([]);
  });

  test("a sync with nothing to say sends nothing", async () => {
    const { core, log, events } = setup();
    await core.apply(A, new ConfigureLogChannelCommand("chan-1"));
    await events.emojiChanged(A);
    expect(log.sent).toEqual([]);
  });

  test("a failing log channel does not break the sync", async () => {
    const { discord, core, log, events } = setup();
    await core.apply(A, new ConfigureLogChannelCommand("chan-1"));
    discord.revokeManageExpressions(A);
    discord.seedEmoji(A, { name: "x", animated: false });
    log.fail = true;
    await events.emojiChanged(A);
  });
});

test.each(["startup catch-up", "7TV change", "hourly Trending Fill"] as const)(
  "%s limits active reconciles and tries every Server",
  async (event) => {
    const { core, discord, events, servers, store } = setup();
    servers.ids = Array.from({ length: MAX_CONCURRENT_RECONCILES * 3 }, (_, i) => `target-${i}`);
    for (const server of servers.ids) {
      discord.addServer(server);
      const state = await store.load(server);
      if (event === "hourly Trending Fill") state.setTrending(true);
      else state.linkUser("u1");
      await store.save(server, state);
    }
    const firstWave = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const attempted: ServerId[] = [];
    let active = 0;
    let peak = 0;
    const waitingServer = servers.ids[MAX_CONCURRENT_RECONCILES];
    if (!waitingServer) throw new Error("Expected a Server waiting for capacity");
    let checkingCommand = false;
    const list = spyOn(discord, "listEmojis").mockImplementation(async (server) => {
      if (checkingCommand && server === waitingServer) return [];
      attempted.push(server);
      peak = Math.max(peak, ++active);
      if (active === MAX_CONCURRENT_RECONCILES) firstWave.resolve();
      try {
        await release.promise;
        if (server === servers.ids[0]) throw new Error("one Server failed");
        return [];
      } finally {
        active--;
      }
    });
    let scheduling: Promise<void>;
    if (event === "hourly Trending Fill") {
      jest.useFakeTimers();
      try {
        events.startTrendingRefresh();
        jest.advanceTimersByTime(HOUR);
        scheduling = events.idle();
      } finally {
        jest.useRealTimers();
      }
    } else if (event === "startup catch-up") scheduling = events.catchUp();
    else scheduling = events.sevenTvChanged({ type: "set-changed", setId: "setA" });
    try {
      await firstWave.promise;
      await Bun.sleep(0);
      expect(peak).toBe(MAX_CONCURRENT_RECONCILES);
      expect(attempted).toHaveLength(MAX_CONCURRENT_RECONCILES);
      checkingCommand = true;
      const command = core.apply(waitingServer, new ConfigureLogChannelCommand("log"));
      const result = await Promise.race([command, Bun.sleep(150).then(() => null)]);
      expect(result?.feedback[0]?.text).toBe("Log channel updated.");
    } finally {
      checkingCommand = false;
      release.resolve();
      await scheduling;
      list.mockRestore();
    }
    expect(peak).toBe(MAX_CONCURRENT_RECONCILES);
    expect(attempted.sort()).toEqual([...servers.ids].sort());
  },
);
