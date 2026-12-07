import { expect, test } from "bun:test";
import { ConfigureLogChannelCommand, SyncCore } from "./index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore } from "../testing/fakes.ts";
import { SquareCropWindow } from "../domain/index.ts";
import { DiscordPort } from "../ports/index.ts";

const SERVER = "server-1";

test("core built from fakes reconciles a Server and keeps hand-made emojis untouched", async () => {
  const discord = new FakeDiscord();
  discord.addServer(SERVER, { boostLevel: 0 });
  discord.seedEmoji(SERVER, { name: "handmade", animated: false });
  const core = new SyncCore(new FakeSevenTv(), discord, new FakeStore());

  const result = await core.reconcile(SERVER);

  expect(result.changes).toEqual([]);
  expect(discord.emojis(SERVER).map((e) => e.name)).toEqual(["handmade"]);
});

test("config command stores the log channel and returns feedback", async () => {
  const discord = new FakeDiscord();
  discord.addServer(SERVER, { boostLevel: 0 });
  const core = new SyncCore(new FakeSevenTv(), discord, new FakeStore());

  const result = await core.apply(SERVER, new ConfigureLogChannelCommand("chan-9"));

  expect(result.feedback.length).toBe(1);
  expect((await core.status(SERVER)).logChannelId).toBe("chan-9");
});

test("an oversized image returns a preview and an import failure instead of a confirmable proposal", async () => {
  const discord = new FakeDiscord();
  discord.addServer(SERVER);
  const sevenTv = new FakeSevenTv();
  const emote = { id: "e1", name: "Oversized", animated: true };
  sevenTv.addEmote(emote, { imageBytes: DiscordPort.EMOJI_MAX_BYTES + 1 });
  const core = new SyncCore(sevenTv, discord, new FakeStore());

  expect(await core.prepareEmoteAdd(SERVER, "https://7tv.app/emotes/e1")).toEqual({
    emote,
    previewImage: { bytes: new Uint8Array(1024), animated: false },
    kind: "not-importable",
    reason: "too-large",
  });
});

test("an oversized croppable image is not importable but keeps its preview and crop offer", async () => {
  const discord = new FakeDiscord();
  discord.addServer(SERVER);
  const sevenTv = new FakeSevenTv();
  const emote = { id: "e1", name: "Oversized", animated: true };
  sevenTv.addEmote(emote);
  const cropWindow = new SquareCropWindow("horizontal", 4, 2);
  sevenTv.setImageSize("e1", DiscordPort.EMOJI_MAX_BYTES + 1);
  sevenTv.setArtworkSize("e1", 8, 4);
  const core = new SyncCore(sevenTv, discord, new FakeStore());

  expect(await core.prepareEmoteAdd(SERVER, "https://7tv.app/emotes/e1")).toEqual({
    kind: "not-importable",
    reason: "too-large",
    emote,
    previewImage: { bytes: new Uint8Array(1024), animated: false },
    cropWindow,
    cropSheet: { bytes: new TextEncoder().encode("crop-sheet"), animated: false },
  });
});

test("a proposal is a snapshot of the emote it was prepared from", async () => {
  const discord = new FakeDiscord();
  discord.addServer(SERVER);
  const store = new FakeStore();
  const sevenTv = new FakeSevenTv();
  sevenTv.addEmote({ id: "e1", name: "Original", animated: false });
  const core = new SyncCore(sevenTv, discord, store);
  const emote = { id: "e1", name: "Original", animated: false };

  const proposal = await core.prepareEmoteCrop(SERVER, emote);
  if (proposal.kind !== "upload") throw new Error("Expected an upload proposal");
  emote.id = "different";
  emote.name = "Changed";
  const { previewImage } = proposal;
  await core.addEmote(SERVER, proposal);

  const [emoji] = discord.emojis(SERVER);
  expect(emoji?.name).toBe("Original");
  expect(emoji && discord.emojiImageSnapshot(emoji.id)).toEqual(previewImage);
  expect((await store.load(SERVER)).requestedEmotes).toMatchObject([
    { sevenTvEmoteId: "e1", requestedName: "Original" },
  ]);
});
test("a proposal keeps its own copy of the image the port returned", async () => {
  const discord = new FakeDiscord();
  discord.addServer(SERVER);
  const sevenTv = new FakeSevenTv();
  sevenTv.addEmote({ id: "e1", name: "Original", animated: false });
  const shared = Uint8Array.of(1, 2, 3);
  sevenTv.shareImageBytes("e1", shared);
  const core = new SyncCore(sevenTv, discord, new FakeStore());

  const proposal = await core.prepareEmoteAdd(SERVER, "https://7tv.app/emotes/e1");
  if (proposal.kind !== "upload") throw new Error("Expected an upload proposal");
  shared.fill(9);
  await core.addEmote(SERVER, proposal);

  const [emoji] = discord.emojis(SERVER);
  expect(emoji && discord.emojiImageSnapshot(emoji.id)?.bytes).toEqual(Uint8Array.of(1, 2, 3));
});

test("core module imports nothing from discord.js, drizzle or sharp", async () => {
  const { Glob } = await import("bun");
  const files = [...new Glob("src/{core,domain,ports}/**/*.ts").scanSync(".")].filter(
    (f) => !f.endsWith(".test.ts"),
  );
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    const text = await Bun.file(f).text();
    expect(text).not.toMatch(/from\s+["'](discord\.js|drizzle-orm|sharp|postgres)/);
  }
});
