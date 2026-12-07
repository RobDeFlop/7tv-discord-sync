import { describe, expect, spyOn, test } from "bun:test";
import type { APIEmbed } from "discord.js";
import { Command, SyncCore } from "../core/index.ts";
import type { ServerId } from "../domain/index.ts";
import { FakeDiscord, FakeSevenTv, FakeStore, noOp } from "../testing/fakes.ts";
import { DiscordPort } from "../ports/index.ts";
import { EmoteAddInteraction, type EmoteAddAction } from "./emote-add-interaction.ts";
import { DetailedSlashReply } from "./detailed-slash-reply.ts";
import { FeedbackRouter } from "./feedback-router.ts";
import { GatewayEvents } from "./gateway-events.ts";
import { FakeLogChannel, FakeServers } from "../testing/bot-fakes.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";
import { SlashRequest, type EmoteAddPreview, type SlashReply } from "./slash-request.ts";
import { defined } from "../testing/assert.ts";

const S = "server-1";
const EMOTE_LINK = "https://7tv.app/emotes/e1";

class FakeRequest extends SlashRequest {
  private readonly replyHistory: SlashReply[] = [];
  private readonly editHistory: string[] = [];
  private readonly editCards: APIEmbed[] = [];
  public editError?: Error;
  public deferred = false;
  public readonly userId = "admin";

  public constructor(
    public readonly commandPath: string,
    private readonly options: Record<string, string | boolean> = {},
    public readonly serverId: ServerId | null = S,
    public readonly isAdministrator = true,
    public readonly createdAt = Date.now(),
  ) {
    super();
  }

  public option(name: string): unknown {
    return this.options[name];
  }

  public async defer(): Promise<void> {
    this.deferred = true;
  }

  public async reply(reply: SlashReply): Promise<void> {
    this.replyHistory.push(structuredClone(reply));
  }

  public async editOriginal(embed: APIEmbed): Promise<void> {
    if (this.editError) throw this.editError;
    this.editCards.push(structuredClone(embed));
    this.editHistory.push(new DetailedSlashReply(embed).text());
  }

  public get editEmbeds(): readonly APIEmbed[] {
    return structuredClone(this.editCards);
  }

  public get edits(): readonly string[] {
    return [...this.editHistory];
  }

  public get replies(): ReadonlyArray<SlashReply> {
    return structuredClone(this.replyHistory);
  }

  public get preview(): EmoteAddPreview | undefined {
    for (const reply of this.replies) if (reply.kind === "emote-add-preview") return reply.preview;
    return undefined;
  }

  /** Card replies as the text fallback reads; previews are left out. */
  public get text(): string {
    return this.replyHistory
      .flatMap((reply) =>
        reply.kind === "embed" ? [new DetailedSlashReply(reply.embed).text()] : [],
      )
      .join("\n");
  }

  public get embed(): APIEmbed {
    const [reply] = this.replies;
    if (reply?.kind !== "embed" || this.replyHistory.length !== 1) {
      throw new Error("Expected one embed reply");
    }
    return reply.embed;
  }
}

class FakeEmoteAddInteraction extends EmoteAddInteraction {
  public embed?: APIEmbed;
  public formValue?: string;
  public preview?: EmoteAddPreview;
  public deferred = false;

  public constructor(
    public readonly previewId: string,
    public readonly action: EmoteAddAction,
    public readonly userId = "admin",
    public readonly serverId = S,
    public readonly isAdministrator = true,
  ) {
    super();
  }

  public async showNameForm(originalName: string): Promise<void> {
    this.formValue = originalName;
  }

  public async defer(): Promise<void> {
    this.deferred = true;
  }

  public async reply(embed: APIEmbed): Promise<void> {
    this.embed = structuredClone(embed);
  }

  public async showPreviewUpdating(): Promise<void> {
    this.deferred = true;
  }

  public async updatePreview(reply: SlashReply): Promise<void> {
    if (reply.kind === "emote-add-preview") this.preview = structuredClone(reply.preview);
    else this.embed = structuredClone(reply.embed);
  }

  public get text(): string {
    return this.embed ? new DetailedSlashReply(this.embed).text() : "";
  }
}

test("FakeRequest snapshots embed replies and returns independent copies", async () => {
  const req = new FakeRequest("sync");
  const embed = { title: "Sync queued", footer: { text: "Check status" } };
  await req.reply({ kind: "embed", embed });

  embed.title = "Changed input";
  embed.footer.text = "Changed input footer";
  const expected: SlashReply[] = [
    { kind: "embed", embed: { title: "Sync queued", footer: { text: "Check status" } } },
  ];
  const replies = req.replies;
  expect(replies).toEqual(expected);

  const recordedEmbed = replies[0];
  if (recordedEmbed?.kind !== "embed") {
    throw new Error("Expected an embed reply");
  }
  const { footer } = recordedEmbed.embed;
  if (!footer) throw new Error("Expected the recorded embed footer");
  footer.text = "Changed returned footer";
  expect(req.replies).toEqual(expected);
});

function setup() {
  const discord = new FakeDiscord();
  discord.addServer(S);
  const sevenTv = new FakeSevenTv();
  const store = new FakeStore();
  const core = new SyncCore(sevenTv, discord, store);
  sevenTv.addUser({ id: "u1", username: "streamer", activeSetId: "setA" });
  sevenTv.addEmote({ id: "e1", name: "Pog", animated: false });
  sevenTv.setEmotes("setA", "A", ["e1"]);
  const log = new FakeLogChannel();
  const feedback = new FeedbackRouter(core, log);
  const events = new GatewayEvents(core, feedback, new FakeServers());
  const registry = new SlashCommandRegistry(core, feedback, log);
  const run = async (path: string, options: Record<string, string | boolean> = {}) => {
    const req = new FakeRequest(path, options);
    await registry.handle(req);
    return req;
  };
  const openPreview = async (link = EMOTE_LINK) => {
    const { preview } = await run("emote add", { link });
    if (preview?.kind !== "ready") throw new Error("Expected an importable emote preview");
    return preview;
  };
  const interact = async (id: string, action: EmoteAddAction) => {
    const request = new FakeEmoteAddInteraction(id, action);
    await registry.handleEmoteAddInteraction(request);
    return request;
  };
  return { discord, sevenTv, store, core, registry, run, openPreview, interact, events, log };
}

describe("access", () => {
  test("non-administrators are refused, ephemerally, and nothing runs", async () => {
    const { registry, discord } = setup();
    const req = new FakeRequest("emote add", { link: "https://7tv.app/emotes/e1" }, S, false);
    await registry.handle(req);
    expect(req.text).toContain("Administrator");
    expect(discord.emojis(S)).toEqual([]);
  });

  test("commands outside a Server are refused", async () => {
    const { registry } = setup();
    const req = new FakeRequest("sync", {}, null);
    await registry.handle(req);
    expect(req.text).toContain("Server");
  });

  test("/sync acknowledges the interaction before replying", async () => {
    const { run } = setup();
    expect((await run("sync")).deferred).toBe(true);
  });

  test("an unexpected failure is answered, not thrown", async () => {
    const { registry } = setup();
    const req = new FakeRequest("status", {}, "unknown-server");
    await registry.handle(req);
    expect(req.text).toContain("went wrong");
  });
});

describe("/emote search", () => {
  test("only the initiating admin can confirm the catalog preview", async () => {
    const { discord, sevenTv, store, run, registry, interact } = setup();
    sevenTv.addEmote({ id: "outside-set", name: "Kappa", animated: false });
    const lookup = spyOn(sevenTv, "findEmoteByExactName");
    const denied = new FakeRequest("emote search", { name: "kappa" }, S, false);
    await registry.handle(denied);
    expect(denied.text).toContain("Administrator");
    expect(lookup).not.toHaveBeenCalled();

    const request = await run("emote search", { name: "kappa" });
    expect(request.deferred).toBe(true);
    expect(request.replies).toHaveLength(1);
    expect(request.preview).toMatchObject({
      originalName: "Kappa",
      emoteUrl: "https://7tv.app/emotes/outside-set",
    });
    const id = request.preview?.id;
    if (!id) throw new Error("Expected an importable search preview");
    const other = new FakeEmoteAddInteraction(id, { kind: "add" }, "another-admin");
    await registry.handleEmoteAddInteraction(other);
    expect(other.text).toContain("no longer active");
    expect(discord.emojis(S)).toEqual([]);
    expect(await store.listServers()).toEqual([]);
    expect((await interact(id, { kind: "add" })).text).toContain("Added Kappa");
    expect((await store.load(S)).requestedEmotes).toEqual([
      { sevenTvEmoteId: "outside-set", requestedName: "Kappa" },
    ]);
    expect(discord.emojis(S).map((emoji) => emoji.name)).toEqual(["Kappa"]);
  });

  test("no match and failed lookups give distinct text replies without previews", async () => {
    const { sevenTv, run } = setup();
    const missing = await run("emote search", { name: "Po" });
    expect(missing.preview).toBeUndefined();
    expect(missing.embed.description).toContain("No exact emote name matched");
    spyOn(sevenTv, "findEmoteByExactName").mockRejectedValueOnce(new Error("offline"));
    const failure = await run("emote search", { name: "Pog" });
    expect(failure.preview).toBeUndefined();
    expect(failure.embed.description).toContain("Could not search 7TV");
  });
});

describe("/emote add preview", () => {
  test("shows the image and original name without importing; Add uses the displayed name", async () => {
    const { discord, sevenTv, store, openPreview, interact } = setup();
    sevenTv.renameEmote("e1", "Pog Champ");
    const preview = await openPreview();
    expect(preview.emoteUrl).toBe(EMOTE_LINK);
    expect(preview.originalName).toBe("Pog Champ");
    expect(preview.defaultName).toBe("Pog_Champ");
    expect(preview.image.bytes.byteLength).toBe(1024);
    expect(discord.emojis(S)).toEqual([]);
    expect(await store.listServers()).toEqual([]);

    sevenTv.renameEmote("e1", "Changed");
    const confirmation = await interact(preview.id, { kind: "add" });
    expect(confirmation.deferred).toBe(true);
    expect(confirmation.text).toContain("Added Pog_Champ");
    expect((await store.load(S)).requestedEmotes).toEqual([
      { sevenTvEmoteId: "e1", requestedName: "Pog_Champ" },
    ]);
    expect(discord.emojis(S).map((e) => e.name)).toEqual(["Pog_Champ"]);
    expect(sevenTv.downloadCount("e1")).toBe(1);
  });

  test("oversized images still show a preview and cannot be imported or write status", async () => {
    const { discord, sevenTv, store, run } = setup();
    sevenTv.renameEmote("e1", "Original Name");
    sevenTv.setImageSize("e1", DiscordPort.EMOJI_MAX_BYTES + 1);

    const request = await run("emote add", { link: EMOTE_LINK });

    expect(request.deferred).toBe(true);
    expect(request.preview?.originalName).toBe("Original Name");
    expect(request.preview?.image.bytes.byteLength).toBeGreaterThan(0);
    expect(request.preview).toMatchObject({
      kind: "blocked",
      importError: expect.stringContaining("cannot be imported"),
    });
    expect(request.preview).toMatchObject({ importError: expect.stringContaining("256 KB") });
    expect(request.preview?.id).toBeUndefined();
    expect(discord.emojis(S)).toEqual([]);
    expect(await store.listServers()).toEqual([]);
  });

  test("reports bad links and failed downloads without opening a preview or writing state", async () => {
    const { run, sevenTv, store } = setup();
    expect((await run("emote add", { link: "nope" })).text).toContain("not a valid 7TV");
    sevenTv.disableDownload("e1");
    const request = await run("emote add", { link: EMOTE_LINK });
    expect(request.preview).toBeUndefined();
    expect(request.text).toContain("could not be downloaded");
    expect(await store.listServers()).toEqual([]);
  });
});

test.each([
  { wide: false, animated: false },
  { wide: true, animated: true },
  { wide: false, animated: true },
])(
  "trimmed previews pick a crop, confirm, and recreate the saved square through the Source Set (wide: $wide, animated: $animated)",
  async ({ wide, animated }) => {
    const { core, discord, interact, registry, run, sevenTv, store } = setup();
    sevenTv.addEmote({ id: "e1", name: "Pog", animated });
    sevenTv.setArtworkSize("e1", wide ? 8 : 4, wide ? 4 : 8);

    const first = animated
      ? await run("emote search", { name: "Pog" })
      : await run("emote add", { link: EMOTE_LINK });
    const full = first.preview;
    if (!full?.id) throw new Error("Expected a full-frame preview");
    expect(full.crop).toMatchObject({
      axis: wide ? "horizontal" : "vertical",
      choices: 5,
      selected: "full-frame",
    });
    expect((await interact(full.id, { kind: "name" })).formValue).toBe("Pog");

    const otherAdmin = new FakeEmoteAddInteraction(full.id, { kind: "frame", choice: 2 }, "other");
    await registry.handleEmoteAddInteraction(otherAdmin);
    expect(otherAdmin.text).toContain("no longer active");
    const cropped = (await interact(full.id, { kind: "frame", choice: 2 })).preview;
    if (!cropped?.id) throw new Error("Expected a cropped preview");
    expect(cropped.image.animated).toBe(animated);
    expect(cropped.id).not.toBe(full.id);
    expect((await interact(full.id, { kind: "submit", name: "Stale" })).text).toContain(
      "no longer active",
    );
    expect(cropped.crop?.selected).toBe(2);
    const expectOffset = (preview: EmoteAddPreview, offset: number) =>
      expect(preview.image.bytes).toEqual(new TextEncoder().encode(String(offset)));
    expectOffset(cropped, 2);
    const shiftedChoice = { kind: "frame", choice: wide ? 3 : 1 } as const;
    const shifted = (await interact(cropped.id, shiftedChoice)).preview;
    if (!shifted?.id) throw new Error("Expected a shifted crop");
    expectOffset(shifted, wide ? 3 : 1);
    const edgeChoice = { kind: "frame", choice: wide ? 4 : 0 } as const;
    const edge = (await interact(shifted.id, edgeChoice)).preview;
    if (!edge?.id) throw new Error("Expected a crop at the edge");
    expectOffset(edge, wide ? 4 : 0);
    expect(edge.crop?.selected).toBe(wide ? 4 : 0);
    expect((await interact(edge.id, edgeChoice)).text).toContain("no longer active");
    expect(await store.listServers()).toEqual([]);
    expect(discord.emojis(S)).toEqual([]);

    const restored = (await interact(edge.id, { kind: "frame", choice: "full-frame" })).preview;
    if (!restored?.id) throw new Error("Expected a restored preview");
    expect(restored.image).toEqual(full.image);
    expect((await interact(cropped.id, { kind: "add" })).text).toContain("no longer active");
    const centered = (await interact(restored.id, { kind: "frame", choice: 2 })).preview;
    if (!centered?.id) throw new Error("Expected a centered crop");
    expect(centered.image).toEqual(cropped.image);
    const finalCrop = (await interact(centered.id, shiftedChoice)).preview;
    if (!finalCrop?.id) throw new Error("Expected an actionable crop");
    expect(finalCrop.image).toEqual(shifted.image);
    const name = animated ? "My_Pog" : "Pog";
    if (animated) expect((await interact(finalCrop.id, { kind: "name" })).formValue).toBe("Pog");
    expect(
      (await interact(finalCrop.id, animated ? { kind: "submit", name } : { kind: "add" })).text,
    ).toContain(`Added ${name}`);
    const [created] = discord.emojis(S);
    if (!created) throw new Error("Expected the approved emoji");
    expect(discord.emojiImageSnapshot(created.id)).toEqual(finalCrop.image);
    expect((await store.load(S)).requestedEmotes).toEqual([
      { sevenTvEmoteId: "e1", requestedName: name, framing: { offset: wide ? 3 : 1 } },
    ]);

    const userLink = "https://7tv.app/users/u1";
    await core.linkSourceSet(S, userLink);
    const managedPreview = (await run("emote add", { link: EMOTE_LINK })).preview;
    expect(managedPreview?.id).toBeDefined();
    expect(managedPreview?.crop?.selected).toBe("full-frame");
    if (!managedPreview?.id) throw new Error("Expected a managed preview");
    const replacement = (await interact(managedPreview.id, { kind: "frame", choice: 2 })).preview;
    if (replacement?.kind !== "ready") throw new Error("Expected a replacement preview");
    expect(replacement.slotNotice).toContain("new Discord ID");
    expect((await interact(replacement.id, { kind: "add" })).text).toContain("no longer active");
    expect(discord.emojis(S)).toEqual([created]);
    expect((await interact(replacement.id, { kind: "cancel" })).text).toContain("Cancelled");
    const next = (await run("emote add", { link: EMOTE_LINK })).preview;
    if (!next?.id) throw new Error("Missing fresh preview");
    const recrop = (await interact(next.id, { kind: "frame", choice: 2 })).preview;
    if (!recrop?.id) throw new Error("Missing fresh crop");
    expect((await interact(recrop.id, { kind: "replace" })).text).toContain(`Replaced ${name}`);
    const [replaced] = discord.emojis(S);
    if (!replaced) throw new Error("Missing replaced emoji");
    expect(replaced.id).not.toBe(created.id);
    expect(discord.emojiImageSnapshot(replaced.id)).toEqual(recrop.image);
    discord.removeEmojiByHand(S, replaced.id);
    const restarted = new SyncCore(sevenTv, discord, store);
    expect((await restarted.reconcile(S)).changes).toMatchObject([
      { type: "created", tier: "source" },
    ]);
    const [recreated] = discord.emojis(S);
    expect(
      recreated && recreated.id !== replaced.id && discord.emojiImageSnapshot(recreated.id),
    ).toEqual(recrop.image);

    const other = "other-server";
    discord.addServer(other);
    const otherPreview = await restarted.prepareEmoteAdd(other, EMOTE_LINK);
    if (otherPreview.kind !== "upload")
      throw new Error("Expected a full-frame preview on the other Server");
    await restarted.addEmote(other, otherPreview);
    const [otherEmoji] = discord.emojis(other);
    expect(otherEmoji && discord.emojiImageSnapshot(otherEmoji.id)).toEqual(full.image);
    expect((await store.load(other)).requestedEmotes).toEqual([
      { sevenTvEmoteId: "e1", requestedName: "Pog" },
    ]);
  },
);

describe("commands translate to core calls", () => {
  test("/emote remove removes a Managed Emote", async () => {
    const { discord, openPreview, interact, run } = setup();
    await interact((await openPreview()).id, { kind: "add" });
    const req = await run("emote remove", { name: "Pog" });
    expect(discord.emojis(S)).toEqual([]);
    expect(req.text).toContain("Removed Pog");
  });

  test("/source link mirrors the Source Set, /source unlink deletes or keeps its emotes", async () => {
    const { discord, run, events, log } = setup();
    await run("config log-channel", { channel: "log" });
    const invalid = await run("source link", { link: "nope" });
    const link = await run("source link", { link: "https://7tv.app/users/u1" });
    expect(link.embed.title).toBe("⏳ Sync queued");
    await events.idle();
    expect(invalid.edits.at(-1)).toContain("not a valid 7TV");
    expect(link.edits.at(-1)).toContain("Linked streamer");
    expect(link.editEmbeds.at(-1)?.fields).toEqual([
      { name: "➕ Added (1)", value: "`Pog`", inline: true },
    ]);
    expect(log.sent).toEqual([]);
    expect(discord.emojis(S).map((e) => e.name)).toEqual(["Pog"]);
    await run("source unlink", { emotes: "delete" });
    expect(discord.emojis(S)).toEqual([]);
  });

  test("/source unlink keep leaves the emotes as Reserved Slots", async () => {
    const { discord, run, events } = setup();
    await run("source link", { link: "https://7tv.app/users/u1" });
    await events.idle();
    await run("source unlink", { emotes: "keep" });
    expect(discord.emojis(S).map((e) => e.name)).toEqual(["Pog"]);
  });

  test.each([
    [{ state: "on", period: "year" }, "Invalid Trending Fill period"],
    [{ state: "on", period: true }, "Invalid Trending Fill period"],
    [{ state: "maybe" }, "Choose on or off"],
    [{}, "Choose on or off"],
  ])(
    "/config trending refuses invalid options %p without queueing a sync",
    async (options, message) => {
      const { run, events, store, sevenTv } = setup();
      const lookups = spyOn(sevenTv, "getTrending");
      const reply = await run("config trending", options);
      await events.idle();
      expect(reply.replies).toHaveLength(1);
      expect(reply.embed.title).not.toContain("Sync queued");
      expect(reply.text).toContain(message);
      expect(reply.edits).toEqual([]);
      expect(await store.listServers()).toEqual([]);
      expect(lookups).not.toHaveBeenCalled();
    },
  );

  test("a missing required option gets a refusal, not a generic failure", async () => {
    const { run, events } = setup();
    const logged = spyOn(console, "warn").mockImplementation(noOp);
    try {
      for (const [path, option] of [
        ["emote add", "link"],
        ["emote search", "name"],
        ["emote remove", "name"],
        ["source link", "link"],
        ["config log-channel", "channel"],
      ] as const) {
        const reply = await run(path);
        expect(reply.text).toContain(`Add the \`${option}\` option and run the command again.`);
        expect(reply.text).not.toContain("went wrong");
        expect(String(logged.mock.lastCall)).toContain("slash_option_rejected");
        expect(String(logged.mock.lastCall)).toContain(`command=${path.replace(" ", "_")}`);
      }
      const unlink = await run("source unlink");
      expect(unlink.text).toContain("delete or keep");
      expect(logged).toHaveBeenCalledTimes(6);
    } finally {
      logged.mockRestore();
    }
    await events.idle();
  });

  test("/config trending on|off applies the validated period and edits the original reply", async () => {
    const { core, run, events } = setup();
    const enabled = await run("config trending", { state: "on", period: "month" });
    await events.idle();
    expect(enabled.edits.at(-1)).toContain("Trending Fill is on (month)");
    expect((await core.status(S)).trending.period).toBe("month");
    const disabled = await run("config trending", { state: "off" });
    await events.idle();
    expect(disabled.edits.at(-1)).toContain("Trending Fill is off");
  });

  test("status and all three queued commands acknowledge while a Server write is blocked", async () => {
    const { core, discord, events, log, run } = setup();
    await run("config log-channel", { channel: "log" });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const createEmoji = discord.createEmoji.bind(discord);
    const create = spyOn(discord, "createEmoji").mockImplementationOnce(async (server, emoji) => {
      started.resolve();
      await release.promise;
      return createEmoji(server, emoji);
    });
    const busy = core.linkSourceSet(S, "https://7tv.app/users/u1");
    await started.promise;
    const requests = Promise.all([
      run("status"),
      run("sync"),
      run("source link", { link: "https://7tv.app/users/u1" }),
      run("config trending", { state: "on" }),
    ]);
    try {
      discord.setQueueProgress(S, { pending: 1, retryingAt: null });
      const replies = await Promise.race([requests, Bun.sleep(150).then(() => null)]);
      expect(replies?.[0]?.embed.fields).toContainEqual({
        name: "Write queue",
        value: "1 write pending",
        inline: true,
      });
      for (const reply of replies?.slice(1) ?? []) {
        expect(reply.embed.title).toBe("⏳ Sync queued");
        expect(reply.edits).toHaveLength(0);
      }
      expect(discord.emojis(S)).toEqual([]);
      expect(log.sent).toEqual([]);
    } finally {
      release.resolve();
      await busy;
      await events.idle();
      create.mockRestore();
    }
    const [, sync, link, trending] = await requests;
    expect(sync.edits.at(-1)).toContain("Sync complete");
    expect(link.edits.at(-1)).toContain("Linked streamer");
    expect(trending.edits.at(-1)).toContain("Trending Fill is on");
  });

  test("/sync edits its private reply with warnings instead of posting publicly", async () => {
    const { sevenTv, run, events, log } = setup();
    await run("source link", { link: "https://7tv.app/users/u1" });
    await events.idle();
    sevenTv.addEmote({ id: "e2", name: "Big", animated: false });
    sevenTv.setImageSize("e2", 10 * 1024 * 1024);
    sevenTv.setEmotes("setA", "A", ["e1", "e2"]);
    await run("config log-channel", { channel: "log" });
    const request = await run("sync");
    await events.idle();
    expect(request.edits.at(-1)).toContain(
      "Big is still over 256 KB after conversion and was skipped.",
    );
    expect(log.sent).toEqual([]);
  });

  test("coalesced syncs update each original private reply", async () => {
    const { core, discord, events, run } = setup();
    const gate = Promise.withResolvers<void>();
    const busy = core.apply(
      S,
      new (class extends Command {
        public override execute(): Promise<void> {
          return gate.promise;
        }
      })(),
    );
    const list = spyOn(discord, "listEmojis");
    try {
      const [first, second] = await Promise.all([run("sync"), run("sync")]);
      expect(first.embed.title).toBe("⏳ Sync queued");
      expect(second.embed.title).toBe("⏳ Sync queued");
      gate.resolve();
      await busy;
      await events.idle();
      expect(first.editEmbeds).toMatchObject([
        { title: "✅ Sync complete", description: "Everything is already up to date." },
      ]);
      expect(second.edits).toEqual(first.edits);
      expect(list).toHaveBeenCalledTimes(2); // the blocking Command and one reconcile
    } finally {
      gate.resolve();
      await busy;
      list.mockRestore();
    }
  });

  test("expired and failed edits for the same sync fall back to one log post", async () => {
    const { core, discord, events, log, registry, run } = setup();
    await run("config log-channel", { channel: "log" });
    const gate = Promise.withResolvers<void>();
    const busy = core.apply(
      S,
      new (class extends Command {
        public override execute(): Promise<void> {
          return gate.promise;
        }
      })(),
    );
    const now = Date.now();
    const expired = new FakeRequest("sync", {}, S, true, now - 14 * 60_000);
    const failed = new FakeRequest("sync", {}, S, true, now);
    failed.editError = new Error("interaction token private-token");
    const logs = spyOn(console, "error").mockImplementation(noOp);
    const clock = spyOn(Date, "now");
    try {
      await Promise.all([registry.handle(expired), registry.handle(failed)]);
      clock.mockReturnValue(now + 61_000);
      discord.revokeManageExpressions(S);
      gate.resolve();
      await busy;
      await events.idle();
      expect(expired.edits).toEqual([]);
      expect(failed.edits).toEqual([]);
      expect(log.sent).toHaveLength(1);
      expect(log.sent[0]?.embeds[0]?.description).toContain("Manage Expressions");
      expect(logs.mock.calls.flat().join("\n")).toContain("sync_reply_edit_failed");
      expect(logs.mock.calls.flat().join("\n")).not.toContain("private-token");
      const { embed } = await run("status");
      expect(embed.fields?.find((field) => field.name === "Latest sync")?.value).toContain(
        "Manage Expressions",
      );
    } finally {
      clock.mockRestore();
      logs.mockRestore();
      gate.resolve();
      await busy;
      await events.idle();
    }
  });

  test("long private sync reports preserve rate-limit notices and mark omitted details", async () => {
    const { core, log } = setup();
    const request = new FakeRequest("sync");
    const observer = new FeedbackRouter(core, log).privateReply(request);
    const details = Array.from({ length: 30 }, (_, i) => ({
      level: "warning" as const,
      text: `Issue ${i}: ${"x".repeat(600)}`,
    }));
    await observer(S, {
      kind: "paused",
      retryAt: Date.now() + 2000,
      result: {
        changes: [],
        feedback: [{ level: "warning", text: "Sync paused by Discord's rate limit." }, ...details],
      },
    });
    await observer(S, {
      kind: "finished",
      result: {
        changes: [],
        feedback: [{ level: "info", text: "Sync resumed after Discord's rate limit." }, ...details],
      },
    });
    const [paused, resumed] = request.editEmbeds;
    expect(paused?.title).toBe("⏸️ Sync paused");
    expect(resumed?.title).toBe("⚠️ Sync finished with warnings");
    for (const [index, notice] of ["Sync paused by", "Sync resumed after"].entries()) {
      const description = request.editEmbeds[index]?.description ?? "";
      expect(description).toContain(notice);
      expect(description).toMatch(/\n…and \d+ more(\n|$)/);
      expect(description.length).toBeLessThanOrEqual(4096);
      // Without Embed Links the same card still fits one message.
      expect(request.edits[index]?.length).toBeLessThanOrEqual(2000);
    }
    expect(log.sent).toEqual([]);
  });

  test("setting fallback includes the setting result and never echoes an invalid link", async () => {
    const { events, log, registry, run } = setup();
    await run("config log-channel", { channel: "log" });

    const expired = Date.now() - 15 * 60_000;
    await registry.handle(
      new FakeRequest(
        "source link",
        { link: "postgres://user:private-token@host/db" },
        S,
        true,
        expired,
      ),
    );
    await events.idle();
    const invalid = JSON.stringify(log.sent);
    expect(invalid).toContain("not a valid 7TV user link");
    expect(invalid).not.toContain("private-token");
    expect(invalid).not.toContain("postgres://");

    await registry.handle(
      new FakeRequest("source link", { link: "https://7tv.app/users/u1" }, S, true, expired),
    );
    await events.idle();
    const valid = JSON.stringify(log.sent);
    expect(valid).toContain("Linked streamer");
    expect(valid).toContain('{"name":"➕ Added (1)","value":"`Pog`","inline":true}');
  });

  test("without a log channel a /sync problem is recorded for /status but not posted", async () => {
    const { sevenTv, run, events, log } = setup();
    await run("source link", { link: "https://7tv.app/users/u1" });
    await events.idle();
    sevenTv.addEmote({ id: "e2", name: "Big", animated: false });
    sevenTv.disableDownload("e2");
    sevenTv.setEmotes("setA", "A", ["e1", "e2"]);
    await run("sync");
    await events.idle();
    expect(log.sent).toEqual([]);
    const { embed } = await run("status");
    expect(embed.title).toBe("⚠️ Action needed");
    expect(embed.fields).toContainEqual({
      name: "Problems",
      value: "- Big could not be downloaded from 7TV.",
    });
  });

  test("/config log-channel stores the channel and confirms with a success card", async () => {
    const { core, run } = setup();
    const req = await run("config log-channel", { channel: "chan-9" });
    expect(req.embed).toMatchObject({ title: "✅ Done", description: "Log channel updated." });
    expect((await core.status(S)).logChannelId).toBe("chan-9");
  });
});

describe("/status", () => {
  test("leads with no action needed and shows unset or idle settings", async () => {
    const { run } = setup();
    const request = await run("status");
    expect(request.deferred).toBe(true);
    expect(request.embed.title).toBe("✅ No action needed");
    expect(request.embed.fields?.slice(2).map((field) => [field.name, field.value])).toEqual([
      ["Write queue", "Idle"],
      ["Linked 7TV user", "Not linked"],
      ["Trending Fill", "Off · week"],
      ["Log channel", "Not set"],
    ]);
    expect(request.embed.fields?.[0]?.value).toStartWith("▱▱▱▱▱▱▱▱▱▱ **0**/50");
    expect(request.embed.fields?.some((field) => field.name === "Problems")).toBe(false);
  });

  test("names the missing permission and tells the admin what to do", async () => {
    const { discord, run } = setup();
    discord.revokeManageExpressions(S);
    const { embed } = await run("status");
    expect(embed.title).toBe("⚠️ Action needed");
    expect(embed.description).toContain("Missing **Manage Expressions**");
    expect(embed.description).toContain("`/sync`");
  });

  test("separates slot usage by quota and tier, and shows configured settings and retry time", async () => {
    const { discord, sevenTv, run, events, interact } = setup();
    discord.seedEmoji(S, { name: "hand", animated: false });
    sevenTv.addEmote({ id: "requested", name: "Requested", animated: true });
    sevenTv.addEmote({ id: "trending", name: "Trending", animated: false });
    sevenTv.setTrending("month", ["trending"]);
    const { preview } = await run("emote add", { link: "https://7tv.app/emotes/requested" });
    if (preview?.id === undefined) throw new Error("Expected an importable emote preview");
    await interact(preview.id, { kind: "add" });
    await run("config trending", { state: "on", period: "month" });
    await run("source link", { link: "https://7tv.app/users/u1" });
    await events.idle();
    await run("config log-channel", { channel: "1234" });
    discord.setQueueProgress(S, { pending: 4, retryingAt: 2_000_000_030_500 });

    const { embed } = await run("status");
    expect(embed.title).toBe("✅ No action needed");
    expect(embed.fields?.map((field) => [field.name, field.value])).toEqual([
      [
        "Static Slots",
        "▰▱▱▱▱▱▱▱▱▱ **3**/50\nReserved Slots: 1\nRequested Emotes: 0\nSource Set: 1\nTrending Fill: 1",
      ],
      // Any use shows at least one filled segment.
      [
        "Animated Slots",
        "▰▱▱▱▱▱▱▱▱▱ **1**/50\nReserved Slots: 0\nRequested Emotes: 1\nSource Set: 0\nTrending Fill: 0",
      ],
      ["Write queue", "4 writes pending. Rate limited by Discord; retrying <t:2000000030:R>."],
      ["Linked 7TV user", "[u1](https://7tv.app/users/u1)"],
      ["Trending Fill", "On · month"],
      ["Log channel", "<#1234>"],
      ["Latest sync", expect.stringMatching(/\*\*\d+\*\* emoji changes?\./)],
    ]);
  });

  test("shows a rename notice without asking the admin to intervene", async () => {
    const { discord, run, events } = setup();
    discord.seedEmoji(S, { name: "Pog", animated: false });
    await run("source link", { link: "https://7tv.app/users/u1" });
    await events.idle();
    const { embed } = await run("status");
    expect(embed.title).toBe("✅ No action needed");
    expect(embed.fields?.find((field) => field.name === "Problems")?.value).toContain("Pog");
  });

  test("fits long problem lists and says how many entries were omitted", async () => {
    const { store, run } = setup();
    const state = await store.load(S);
    const problemCount = 80;
    for (let i = 0; i < problemCount; i++) {
      state.problemLedger.observe({
        kind: "too-large",
        message: `Problem ${i + 1}: ${"x".repeat(i === 0 ? 1500 : 50)}`,
      });
    }
    await store.save(S, state);

    const { embed } = await run("status");
    expect(embed.title).toBe("⚠️ Action needed");
    const value = embed.fields?.find((field) => field.name === "Problems")?.value ?? "";
    expect(value.length).toBeLessThanOrEqual(1024);
    const entries = value.split("\n");
    const summary = entries.pop();
    expect(entries[0]).toMatch(/^- Problem 1: .+…$/);
    expect(entries[1]).toStartWith("- Problem 2:");
    expect(entries.length).toBeLessThan(problemCount);
    expect(summary).toBe(`${problemCount - entries.length} more omitted.`);
  });
});

describe("registration", () => {
  test("registers the five-root tree, all admin-only", () => {
    const { registry } = setup();
    const defs = registry.definitions();
    const tree = defs.map((d) => [d.name, (d.options ?? []).map((o) => o.name)]);
    expect(tree).toEqual([
      ["emote", ["add", "search", "remove"]],
      ["source", ["link", "unlink"]],
      ["config", ["trending", "log-channel"]],
      ["sync", []],
      ["status", []],
    ]);
    const emote = defined(defs.find((d) => d.name === "emote"));
    expect(emote.options?.find((o) => o.name === "add")).toMatchObject({
      options: [{ name: "link", required: true }],
    });
    for (const d of defs) expect(d.default_member_permissions).toBe("8");
  });
});
