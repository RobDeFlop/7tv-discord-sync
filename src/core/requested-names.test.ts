import { describe, expect, spyOn, test } from "bun:test";
import { SyncCore } from "./index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore } from "../testing/fakes.ts";
import { SquareCropWindow } from "../domain/index.ts";
import { DiscordPort, RateLimitError } from "../ports/index.ts";
import { prepareRequestedEmote } from "../testing/requested-emotes.ts";
import type { ConfirmableEmoteProposal } from "./index.ts";

const S = "server-1";
const userLink = "https://7tv.app/users/u1";

function setup() {
  const discord = new FakeDiscord();
  discord.addServer(S, { boostLevel: 0 });
  const sevenTv = new FakeSevenTv();
  const store = new FakeStore();
  const core = new SyncCore(sevenTv, discord, store);
  sevenTv.addUser({ id: "u1", username: "streamer", activeSetId: "setA" });
  sevenTv.addEmote({ id: "a", name: "AA", animated: false });
  sevenTv.addEmote({ id: "b", name: "BB", animated: false });
  sevenTv.setEmotes("setA", "Main", ["a"]);
  const names = () =>
    discord
      .emojis(S)
      .map((e) => e.name)
      .sort();
  const prepare = (id = "a"): Promise<ConfirmableEmoteProposal> =>
    prepareRequestedEmote(core, S, id);
  const fill = (count: number) => {
    for (let i = 0; i < count; i++) discord.seedEmoji(S, { name: `hand${i}`, animated: false });
  };
  return { discord, sevenTv, store, core, names, prepare, fill };
}

describe("Requested Emote proposal and confirmation", () => {
  test("adds the exact name and bytes previously shown without writing during preview", async () => {
    const { core, discord, names, prepare, sevenTv, store } = setup();
    sevenTv.renameEmote("a", "Cat Face");
    const prepared = await prepare();
    expect(prepared.defaultName).toBe("Cat_Face");
    expect(await store.listServers()).toEqual([]);
    expect(names()).toEqual([]);
    sevenTv.renameEmote("a", "Changed");
    expect((await core.addEmote(S, prepared)).feedback).toEqual([
      { level: "info", text: "Added Cat_Face." },
    ]);
    expect(sevenTv.downloadCount("a")).toBe(1);
    const [emoji] = discord.emojis(S);
    expect(emoji && discord.emojiImageSnapshot(emoji.id)).toEqual(prepared.previewImage);
    expect((await store.load(S)).requestedEmotes).toEqual([
      { sevenTvEmoteId: "a", requestedName: "Cat_Face" },
    ]);
  });

  test("only an admin preview asks for a crop sheet; sync uploads skip it", async () => {
    const { core, prepare, sevenTv } = setup();
    sevenTv.setArtworkSize("a", 8, 4);
    await core.linkSourceSet(S, userLink);
    expect(sevenTv.downloadCount("a")).toBe(1);
    expect(sevenTv.requestedCropSheet("a")).toBe(false);
    expect((await prepare()).cropSheet).toBeDefined();
    expect(sevenTv.requestedCropSheet("a")).toBe(true);
  });

  test("a saved crop alone does not make sync recreate an emoji", async () => {
    const { core, discord, sevenTv, store } = setup();
    const emote = await sevenTv.resolveEmoteLink("https://7tv.app/emotes/a");
    const crop = await core.prepareEmoteCrop(S, emote);
    if (crop.kind === "refused" || crop.kind === "not-importable")
      throw new Error("Expected a prepared crop");
    await core.addEmote(S, crop);
    const [existing] = discord.emojis(S);
    if (!existing) throw new Error("Expected the approved emoji");
    discord.removeEmojiByHand(S, existing.id);
    const restarted = new SyncCore(sevenTv, discord, store);
    expect((await restarted.reconcile(S)).changes).toEqual([]);
    expect(discord.emojis(S)).toEqual([]);
  });

  test("a crop cannot replace or promote an emoji that sync placed while the preview was open", async () => {
    const { core, discord, sevenTv, store } = setup();
    const emote = await sevenTv.resolveEmoteLink("https://7tv.app/emotes/a");
    const crop = await core.prepareEmoteCrop(S, emote);
    if (crop.kind === "refused" || crop.kind === "not-importable")
      throw new Error("Expected a prepared crop");
    await core.linkSourceSet(S, userLink);
    const reserved = discord.seedEmoji(S, { name: "Custom", animated: false });
    const before = discord.emojis(S);
    const result = await core.addEmote(S, crop, "Custom");
    expect(result.feedback[0]?.reason).toBe("emote-crop-unavailable");
    expect(result.changes).toEqual([]);
    expect(discord.emojis(S)).toEqual(before);
    const state = await store.load(S);
    expect(state.requestedEmotes).toEqual([]);
    expect(state.findManaged("a")?.tier).toBe("source");
    expect(state.findManagedByEmoji(reserved.id)).toBeUndefined();
  });

  async function replacement(atQuota: boolean, over = 0) {
    const env = setup();
    env.sevenTv.setImageSize("a", 16);
    await env.core.linkSourceSet(S, userLink);
    if (atQuota) env.fill(49 + over);
    const original = env.discord.emojis(S)[0];
    if (!original) throw new Error("Missing original");
    const backup = env.discord.emojiImageSnapshot(original.id);
    const emote = await env.sevenTv.resolveEmoteLink("https://7tv.app/emotes/a");
    env.sevenTv.setArtworkSize("a", 8, 4);
    const preview = await env.core.prepareEmoteCrop(S, emote, { offset: 1 });
    if (preview.kind === "refused" || preview.kind === "not-importable") {
      if (over === 0) throw new Error("Missing replacement");
      return {
        ...env,
        original,
        backup,
        refusal: preview,
        confirm: () => Promise.reject(new Error("No replacement was prepared")),
      };
    }
    return {
      ...env,
      original,
      backup,
      refusal: undefined,
      confirm: () => env.core.addEmote(S, preview),
    };
  }

  test.each([false, true])(
    "replaces only the approved ID with the previewed crop (at quota: %p)",
    async (atQuota) => {
      const { discord, store, confirm, original } = await replacement(atQuota);
      const reserved = discord.emojis(S).slice(1);
      expect((await confirm()).feedback).toContainEqual({
        level: "info",
        text: "Replaced AA with the approved crop.",
      });
      const current = discord.emojis(S).find((e) => e.name === "AA");
      if (!current) throw new Error("Missing replacement");
      expect(current.id).not.toBe(original.id);
      expect(discord.emojiImageSnapshot(current.id)?.bytes).toEqual(new TextEncoder().encode("1"));
      expect(discord.emojis(S).filter((e) => e.name !== "AA")).toEqual(reserved);
      const state = await store.load(S);
      expect(state.findManaged("a")?.discordEmojiId).toBe(current.id);
      expect(state.findRequested("a")?.framing).toEqual({ offset: 1 });
      expect((await confirm()).feedback[0]?.reason).toBe("emote-crop-unavailable");
    },
  );

  test("a crop preview at the limit deletes first, but one over the limit is refused without a deletion", async () => {
    const full = await replacement(true);
    expect(full.refusal).toBeUndefined();
    expect((await full.confirm()).feedback).toContainEqual({
      level: "info",
      text: "Replaced AA with the approved crop.",
    });
    const over = await replacement(true, 1);
    expect(over.discord.emojis(S)).toHaveLength(51);
    expect(over.refusal?.kind === "refused" ? over.refusal.feedback.text : undefined).toContain(
      "would not free a usable slot",
    );
    expect(over.discord.emojis(S)).toContainEqual(over.original);
    expect(over.discord.emojis(S)).toHaveLength(51);
  });

  test("confirming a delete-first crop deletes at the limit, but refuses without a deletion once the quota is over it", async () => {
    const full = await replacement(true);
    expect((await full.confirm()).feedback).toContainEqual({
      level: "info",
      text: "Replaced AA with the approved crop.",
    });
    const { fill, discord, confirm, original } = await replacement(true);
    fill(1);
    expect(discord.emojis(S)).toHaveLength(51);
    const result = await confirm();
    expect(result.feedback[0]?.text).toContain("The slot availability changed");
    expect(result.changes).toEqual([]);
    expect(discord.emojis(S)).toHaveLength(51);
    expect(discord.emojis(S)).toContainEqual(original);
  });

  test("a free-slot preview cannot authorize deleting first if the quota fills", async () => {
    const { fill, discord, confirm, original } = await replacement(false);
    fill(49);
    expect((await confirm()).feedback[0]?.text).toContain("no emoji was deleted");
    expect(discord.emojis(S)).toContainEqual(original);
  });

  test("a failed staged upload leaves the original in place", async () => {
    const { discord, confirm, original } = await replacement(false);
    discord.failNextCreates(S, new Error("upload failed"));
    await expect(confirm()).rejects.toThrow("upload failed");
    expect(discord.emojis(S)).toEqual([original]);
  });

  test("a failed original deletion rolls back the staged upload", async () => {
    const { discord, store, confirm, original } = await replacement(false);
    discord.failNextDeletes(S, new Error("delete failed"));
    expect((await confirm()).feedback[0]?.text).toContain("crop was not saved");
    expect(discord.emojis(S)).toEqual([original]);
    expect((await store.load(S)).findManaged("a")?.discordEmojiId).toBe(original.id);
  });

  test("a failed rollback keeps the original, and the next sync deletes the staged emoji", async () => {
    const { discord, store, core, confirm, original } = await replacement(false);
    discord.failNextDeletes(S, new Error("delete failed"), new Error("cleanup failed"));
    const result = await confirm();
    const orphan = discord.emojis(S).find((e) => e.id !== original.id);
    if (!orphan) throw new Error("Expected the staged emoji to remain");
    expect(orphan.name).toBe("crop_preview");
    expect(result.feedback.map((f) => f.text)).toContainEqual(
      expect.stringContaining(`crop_preview (ID ${orphan.id})`),
    );
    expect(result.feedback.map((f) => f.text)).toContainEqual(
      expect.stringContaining("crop was not saved"),
    );
    const state = await store.load(S);
    expect(state.findManaged("a")?.discordEmojiId).toBe(original.id);
    expect(state.findManagedByEmoji(orphan.id)).toBeDefined();

    await core.reconcile(S);
    expect(discord.emojis(S)).toEqual([original]);
    expect((await store.load(S)).findRequested("a")).toEqual(state.findRequested("a"));
  });

  test("a failed save after deleting the original keeps the staged replacement", async () => {
    const { discord, store, confirm, original } = await replacement(false);
    // The staged upload saves; the original's deletion fails to save once.
    store.failSavesAfter(1, new Error("save failed"), 1);
    await expect(confirm()).rejects.toThrow("save failed");
    const [staged, ...others] = discord.emojis(S);
    expect(others).toEqual([]);
    expect(staged?.id).not.toBe(original.id);
    expect((await store.load(S)).findManaged("a")?.discordEmojiId).toBe(staged?.id);
  });

  test.each([false, true])(
    "a failed save after a delete-first upload stops the run (restoring: %p)",
    async (restoring) => {
      const { discord, store, confirm, original } = await replacement(true);
      if (restoring) discord.failNextCreates(S, new Error("upload failed"));
      // The deletion and the request save; the upload's save fails once.
      store.failSavesAfter(2, new Error("save failed"), 1);
      await expect(confirm()).rejects.toThrow("save failed");
      const placed = discord.emojis(S).find((e) => e.name === "AA");
      expect(placed?.id).not.toBe(original.id);
      expect((await store.load(S)).findManaged("a")?.discordEmojiId).toBe(placed?.id);
    },
  );

  test("a process killed during a delete-first upload keeps the saved request", async () => {
    const { core, discord, store, confirm, prepare } = await replacement(true);
    await core.addEmote(S, await prepare());
    const request = (await store.load(S)).findRequested("a");
    expect(request).toBeDefined();
    spyOn(discord, "createEmoji").mockImplementation(async () => {
      store.failSavesAfter(0, new Error("killed"));
      throw new Error("killed");
    });
    await expect(confirm()).rejects.toThrow("killed");
    expect((await store.load(S)).findRequested("a")).toEqual(request);
  });

  test("the replacement is reported under the name it has on Discord", async () => {
    const { confirm } = await replacement(false);
    const { changes } = await confirm();
    expect(changes).toEqual([
      expect.objectContaining({ type: "deleted", name: "AA", reason: "replaced" }),
      expect.objectContaining({ type: "created", name: "AA" }),
    ]);
  });

  test("a failed rename after a crop replacement keeps the emoji under its staging name", async () => {
    const { discord, store, confirm, original } = await replacement(false);
    discord.failNextRenames(S, new Error("rename failed"));
    const result = await confirm();
    const staged = discord.emojis(S).find((e) => e.id !== original.id);
    if (!staged) throw new Error("Expected the staged emoji to remain");
    expect(staged.name).toBe("crop_preview");
    expect(result.changes).toEqual([
      expect.objectContaining({ type: "deleted", name: "AA", reason: "replaced" }),
      expect.objectContaining({ type: "created", name: "crop_preview", sevenTvEmoteId: "a" }),
    ]);
    expect(result.feedback).toContainEqual({
      level: "error",
      text: "The crop was saved as crop_preview, but restoring the name AA failed. Use Choose name on a full-frame preview to rename it.",
    });
    const state = await store.load(S);
    expect(state.findManaged("a")?.discordEmojiId).toBe(staged.id);
    expect(state.findRequested("a")?.requestedName).toBe("AA");
  });

  test("a rate-limited rename after a crop replacement still records the emoji and pauses the command", async () => {
    const { discord, store, confirm, original } = await replacement(false);
    discord.failNextRenames(S, new RateLimitError(2000));
    const result = await confirm();
    expect(result.feedback.map((f) => f.text)).toContainEqual(
      expect.stringContaining("Discord stopped this command before it finished."),
    );
    expect(result.changes).toContainEqual(
      expect.objectContaining({ type: "created", name: "crop_preview", sevenTvEmoteId: "a" }),
    );
    const staged = discord.emojis(S).find((e) => e.id !== original.id);
    if (!staged) throw new Error("Expected the staged emoji to remain");
    expect(staged.name).toBe("crop_preview");
    const state = await store.load(S);
    expect(state.findManaged("a")?.discordEmojiId).toBe(staged.id);
    expect(state.findRequested("a")?.requestedName).toBe("AA");
  });

  test("a missing backup at quota prevents deletion", async () => {
    const { confirm, discord, original } = await replacement(true);
    discord.forgetEmojiImage(original.id);
    expect((await confirm()).feedback[0]?.text).toContain("No emoji was deleted");
    expect(discord.emojis(S)).toContainEqual(original);
  });

  test("uploads that follow the delete wait out long rate limits", async () => {
    const { confirm, discord } = await replacement(true);
    discord.failNextCreates(S, new Error("upload failed"));
    const create = spyOn(discord, "createEmoji");
    await confirm();
    expect(create.mock.calls.map(([, emoji]) => emoji.waitOutRateLimit)).toEqual([true, true]);
  });

  test("a rejected staged upload is reported under the emote's name", async () => {
    const { confirm, discord, original } = await replacement(false);
    discord.rejectUploadsOf("crop_preview");
    expect((await confirm()).feedback).toContainEqual({
      level: "error",
      text: "Discord rejected the upload of AA.",
    });
    expect(discord.emojis(S)).toContainEqual(original);
  });

  test.each([false, true])(
    "reports the actual restoration outcome after a failed crop upload (restore fails: %p)",
    async (fails) => {
      const { confirm, discord, backup, original, store } = await replacement(true);
      discord.failNextCreates(
        S,
        new Error("upload failed"),
        ...(fails ? [new Error("restore failed")] : []),
      );
      const result = await confirm();
      expect(result.feedback[0]?.text).toContain(
        fails ? "restore the original image failed" : "Restored the original image",
      );
      const state = await store.load(S);
      expect(state.findRequested("a")).toBeUndefined();
      const restored = discord.emojis(S).find((e) => e.name === "AA");
      if (fails) {
        expect(restored).toBeUndefined();
        expect(state.findManaged("a")).toBeUndefined();
      } else {
        if (!restored) throw new Error("Missing restored emoji");
        expect(restored.id).not.toBe(original.id);
        expect(discord.emojiImageSnapshot(restored.id)).toEqual(backup);
        expect(state.findManaged("a")?.toSnapshot()).toMatchObject({
          discordEmojiId: restored.id,
          tier: "source",
        });
      }
    },
  );

  test("an approved suffixed default warns once and stays current while managed", async () => {
    const { core, discord, prepare } = setup();
    discord.seedEmoji(S, { name: "AA", animated: false });
    const prepared = await prepare();
    expect(prepared.defaultName).toBe("AA_2");
    expect(
      (await core.addEmote(S, prepared)).feedback.filter(({ level }) => level === "warning"),
    ).toHaveLength(1);
    expect(
      (await core.addEmote(S, await prepare())).feedback.filter(({ level }) => level === "warning"),
    ).toEqual([]);
    await core.reconcile(S);
    expect((await core.status(S)).problems).toMatchObject([
      { kind: "renamed-with-suffix", sevenTvEmoteId: "a" },
    ]);
    await core.removeEmote(S, "AA_2");
    await core.reconcile(S);
    expect((await core.status(S)).problems).toEqual([]);
  });

  test("the preview's name and Displacement plan agree even when the victim owns the name", async () => {
    const { core, sevenTv, fill, names, prepare } = setup();
    fill(49);
    await core.linkSourceSet(S, userLink);
    sevenTv.renameEmote("b", "AA");
    const prepared = await prepare("b");
    expect(prepared.defaultName).toBe("AA");
    expect(prepared.slotNotice).toContain("Managed Emote (AA)");
    const result = await core.addEmote(S, prepared);
    expect(result.changes).toEqual([
      { type: "deleted", name: "AA", reason: "displaced" },
      { type: "created", name: "AA", sevenTvEmoteId: "b", tier: "requested", animated: false },
    ]);
    expect(names()).toHaveLength(50);
  });

  test("a newly required Displacement cannot delete an emoji the admin did not see", async () => {
    const { core, discord, fill, names, prepare } = setup();
    fill(48);
    await core.linkSourceSet(S, userLink);
    const prepared = await prepare("b");
    expect(prepared.slotNotice).toBeUndefined();
    discord.seedEmoji(S, { name: "held", animated: false });
    expect((await core.addEmote(S, prepared)).feedback[0]).toMatchObject({
      reason: "emote-slot-changed",
    });
    expect(names()).toContain("AA");
    expect(names()).not.toContain("BB");
  });

  test("a full quota with no possible Displacement previews the condition and confirms without a write", async () => {
    const { core, fill, prepare, names } = setup();
    fill(50);
    const prepared = await prepare();
    expect(prepared.slotNotice).toContain("No Managed Emote is eligible for displacement");
    const result = await core.addEmote(S, prepared);
    expect(result.feedback[0]?.text).toContain("No free static slot");
    expect(result.changes).toEqual([]);
    expect(names()).toHaveLength(50);
  });

  test("an over-quota Server cannot place an emote by displacing only one victim", async () => {
    const { core, discord, fill, prepare } = setup();
    fill(49);
    await core.linkSourceSet(S, userLink);
    discord.seedEmoji(S, { name: "held", animated: false });
    const before = discord.emojis(S);
    const prepared = await prepare("b");
    expect(prepared.slotNotice).toContain("No Managed Emote is eligible for displacement");
    const result = await core.addEmote(S, prepared);
    expect(result.feedback[0]?.text).toContain("No free static slot");
    expect(result.changes).toEqual([]);
    expect(discord.emojis(S)).toEqual(before);
  });

  test("a name taken by an overlapping confirmation fails under the Server lock", async () => {
    const { core, names, prepare } = setup();
    const [first, second] = await Promise.all([prepare(), prepare("b")]);
    const outcomes = await Promise.all([
      core.addEmote(S, first, "Same"),
      core.addEmote(S, second, "same"),
    ]);
    expect(outcomes.flatMap(({ changes }) => changes)).toHaveLength(1);
    const errors = outcomes
      .flatMap(({ feedback }) => feedback)
      .filter(({ level }) => level === "error");
    expect(errors).toMatchObject([{ reason: "emote-name-taken" }]);
    expect(names()).toHaveLength(1);
  });

  test("a name changed on an existing Managed Emote must be reviewed again", async () => {
    const { core, discord, prepare, store } = setup();
    await core.linkSourceSet(S, userLink);
    const prepared = await prepare();
    const [existing] = discord.emojis(S);
    if (!existing) throw new Error("Expected a Source Set emoji");
    await discord.renameEmoji(S, existing.id, "Changed");
    expect((await core.addEmote(S, prepared)).feedback[0]).toMatchObject({
      reason: "emote-name-changed",
    });
    expect((await store.load(S)).findManaged("a")?.tier).toBe("source");
  });

  test("a promotion rechecks a custom name and never chooses a suffix on conflict", async () => {
    const { core, discord, names, prepare, store } = setup();
    await core.linkSourceSet(S, userLink);
    const prepared = await prepare();
    discord.seedEmoji(S, { name: "Wave", animated: false });
    expect((await core.addEmote(S, prepared, "Wave")).feedback[0]?.reason).toBe("emote-name-taken");
    expect((await store.load(S)).findManaged("a")?.tier).toBe("source");
    const result = await core.addEmote(S, prepared, "Ocean");
    expect(names()).toEqual(["Ocean", "Wave"]);
    expect(result.changes).toContainEqual({ type: "renamed", from: "AA", to: "Ocean" });
    expect((await store.load(S)).findManaged("a")?.tier).toBe("requested");
  });

  test("an unavailable 7TV image falls back to the existing Discord emoji and promotes it in place", async () => {
    const { core, discord, prepare, sevenTv, store } = setup();
    await core.linkSourceSet(S, userLink);
    const [existing] = discord.emojis(S);
    if (!existing) throw new Error("Expected a Source Set emoji");
    sevenTv.disableDownload("a");
    const prepared = await prepare();
    expect(prepared.kind).toBe("promote");
    expect(discord.emojiImageSnapshot(existing.id)).toEqual(prepared.previewImage);
    const result = await core.addEmote(S, prepared);
    expect(result.feedback[0]?.text).toBe("AA is now a Requested Emote.");
    expect(discord.emojis(S)).toEqual([existing]);
    expect((await store.load(S)).findManaged("a")?.discordEmojiId).toBe(existing.id);
  });

  test("an oversized croppable 7TV image still falls back to the existing Discord emoji and keeps the crop offer", async () => {
    const { core, discord, prepare, sevenTv, store } = setup();
    await core.linkSourceSet(S, userLink);
    const [existing] = discord.emojis(S);
    if (!existing) throw new Error("Expected a Source Set emoji");
    const cropWindow = new SquareCropWindow("horizontal", 4, 2);
    sevenTv.setImageSize("a", DiscordPort.EMOJI_MAX_BYTES + 1);
    sevenTv.setArtworkSize("a", 8, 4);
    const original = discord.emojiImageSnapshot(existing.id);
    if (!original) throw new Error("Expected the existing emoji image");
    const preview = await prepare();
    expect(preview.previewImage).toEqual(original);
    expect(preview.cropWindow).toEqual(cropWindow);
    expect(preview.cropSheet).toBeDefined();
    const result = await core.addEmote(S, preview);
    expect(result.feedback[0]?.text).toBe("AA is now a Requested Emote.");
    expect(discord.emojis(S)).toEqual([existing]);
    expect((await store.load(S)).findManaged("a")?.discordEmojiId).toBe(existing.id);
  });

  test("a fallback preview cannot promote a different Discord emoji with the same name", async () => {
    const { core, discord, prepare, sevenTv, store } = setup();
    await core.linkSourceSet(S, userLink);
    const [existing] = discord.emojis(S);
    if (!existing) throw new Error("Expected a Source Set emoji");
    sevenTv.setImageSize("a", DiscordPort.EMOJI_MAX_BYTES + 1);
    const prepared = await prepare();
    discord.removeEmojiByHand(S, existing.id);
    sevenTv.setImageSize("a", 1024);
    await core.reconcile(S);
    const [recreated] = discord.emojis(S);
    expect(recreated?.id).not.toBe(existing.id);
    const result = await core.addEmote(S, prepared, "Wave");
    expect(result.changes).toEqual([]);
    expect(result.feedback[0]?.reason).toBe("emote-promotion-unavailable");
    expect((await store.load(S)).findManaged("a")?.tier).toBe("source");
  });

  test("a prepared upload can still be placed if the existing emoji goes away", async () => {
    const { core, discord, prepare, sevenTv } = setup();
    await core.linkSourceSet(S, userLink);
    const [existing] = discord.emojis(S);
    if (!existing) throw new Error("Expected a Source Set emoji");
    await discord.renameEmoji(S, existing.id, "MirrorName");
    const prepared = await prepare();
    discord.removeEmojiByHand(S, existing.id);
    sevenTv.disableDownload("a");
    expect((await core.addEmote(S, prepared)).feedback[0]?.text).toBe("Added MirrorName.");
    const [created] = discord.emojis(S);
    expect(created?.id).not.toBe(existing.id);
    expect(created && discord.emojiImageSnapshot(created.id)).toEqual(prepared.previewImage);
  });

  test("an upload failure persists the displaced victim as pending until reconciliation restores it", async () => {
    const { core, discord, fill, names, prepare } = setup();
    fill(49);
    await core.linkSourceSet(S, userLink);
    const prepared = await prepare("b");
    discord.failCreatesAfter(S, 0, new Error("upload failed"));
    expect(
      (await core.addEmote(S, prepared)).feedback.filter(({ level }) => level === "error")[0]?.text,
    ).toMatch(/AA.*next sync/);
    expect((await core.status(S)).problems).toMatchObject([
      { kind: "pending", sevenTvEmoteId: "a" },
    ]);
    discord.allowCreates(S);
    await core.reconcile(S);
    expect(names()).toContain("AA");
    expect((await core.status(S)).problems).toEqual([]);
  });
});
