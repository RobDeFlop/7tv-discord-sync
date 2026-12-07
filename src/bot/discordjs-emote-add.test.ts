import { expect, mock, test } from "bun:test";
import {
  ActionRowBuilder,
  type APISelectMenuOption,
  ComponentType,
  PermissionsBitField,
  PermissionFlagsBits,
  MessageFlags,
  type ModalBuilder,
  type ChatInputCommandInteraction,
  type Interaction,
  type InteractionEditReplyOptions,
  type InteractionReplyOptions,
} from "discord.js";
import { DiscordJsSlashRequest } from "./discordjs-bot.ts";
import { DiscordJsEmoteAddInteraction } from "./discordjs-emote-add.ts";
import type { EmoteAddButtonKind } from "./emote-add-interaction.ts";
import { defined } from "../testing/assert.ts";
import { noOp } from "../testing/fakes.ts";

const sheet = { bytes: new Uint8Array([8, 9]), animated: false };

const preview = {
  kind: "ready",
  id: "preview-id",
  emoteUrl: "https://7tv.app/emotes/e1",
  originalName: "Pog Champ",
  defaultName: "Pog_Champ",
  image: { animated: true, bytes: new Uint8Array([1, 2, 3]) },
} as const;

test.each([true, false])(
  "private preview preserves the names, link and confirmation buttons (Embed Links: %s)",
  async (hasEmbedLinks) => {
    const interaction = {
      appPermissions: new PermissionsBitField(hasEmbedLinks ? PermissionFlagsBits.EmbedLinks : 0n),
      deferred: false,
      deferReply: mock(async (_options: { flags: MessageFlags }) => {
        interaction.deferred = true;
      }),
      editReply: mock(async (_options: InteractionEditReplyOptions) => noOp()),
    };
    const request = new DiscordJsSlashRequest(
      interaction as unknown as ChatInputCommandInteraction,
    );
    await request.defer();
    const slotNotice = "Adding this emote could remove a lower-precedence Managed Emote.";
    await request.reply({ kind: "emote-add-preview", preview: { ...preview, slotNotice } });
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const [reply] = defined(interaction.editReply.mock.calls[0]);
    if (hasEmbedLinks) {
      expect(reply.files).toEqual([
        { name: "preview.gif", attachment: Buffer.from(preview.image.bytes) },
      ]);
      expect(reply.embeds?.[0]).toMatchObject({
        title: "➕ Confirm emote add",
        url: preview.emoteUrl,
        description: slotNotice,
        image: { url: "attachment://preview.gif" },
        fields: [
          { name: "Original 7TV name", value: "Pog Champ" },
          { name: "Add as", value: "Pog\\_Champ" },
          { name: "7TV emote", value: `[Open on 7TV](${preview.emoteUrl})` },
        ],
      });
    } else {
      expect(reply.embeds).toBeUndefined();
      expect(reply.files).toBeUndefined();
      expect(reply.content).toStartWith(
        `**➕ Confirm emote add**\n\n${preview.emoteUrl}\n\n${slotNotice}`,
      );
      expect(reply.content).toContain("**Original 7TV name**\nPog Champ");
      expect(reply.content).toContain("**Add as**\nPog\\_Champ");
      expect(reply.content).toContain(preview.emoteUrl);
    }
    const row = reply.components?.[0];
    if (!(row instanceof ActionRowBuilder)) throw new Error("Expected emote preview buttons");
    const buttons = row.toJSON().components;
    expect(buttons).toMatchObject([
      { label: "Add" },
      { label: "Choose name" },
      { label: "Cancel" },
    ]);
    expect(
      buttons.map(
        (button) =>
          DiscordJsEmoteAddInteraction.from({
            customId: "custom_id" in button ? button.custom_id : undefined,
            isButton: () => true,
          } as unknown as Interaction)?.action.kind,
      ),
    ).toEqual(["add", "name", "cancel"]);
  },
);

test("button IDs route only known preview actions", () => {
  const route = (customId: string) =>
    DiscordJsEmoteAddInteraction.from({ customId, isButton: () => true } as unknown as Interaction);
  const kinds: EmoteAddButtonKind[] = ["replace", "add", "name", "cancel"];
  expect(kinds.map((kind) => route(`emote-add:p1:${kind}`)?.action.kind)).toEqual(kinds);
  for (const kind of ["submit", "frame", "constructor", "toString", "bogus", ""])
    expect(route(`emote-add:p1:${kind}`)).toBeNull();
  expect(route("emote-add:p1")).toBeNull();
});

test("a cropped Managed Emote requires an explicit replacement button, not Add or Choose name", () => {
  const reply = DiscordJsEmoteAddInteraction.previewReply(
    {
      ...preview,
      replacementLabel: "Delete and replace WOAH",
      crop: { sheet, axis: "horizontal", choices: 5, selected: "full-frame" },
    },
    true,
  );
  const row = reply.components?.[0];
  if (!(row instanceof ActionRowBuilder)) throw new Error("Missing replacement buttons");
  expect(row.toJSON().components).toMatchObject([
    { label: "Delete and replace WOAH", custom_id: "emote-add:preview-id:replace" },
    { label: "Cancel" },
  ]);
});

test("an oversized preview renders its image and explanation without confirmation controls", () => {
  const importError = "This emote cannot be imported.";
  const reply = DiscordJsEmoteAddInteraction.previewReply(
    {
      kind: "blocked",
      emoteUrl: preview.emoteUrl,
      originalName: preview.originalName,
      image: { ...preview.image, animated: false },
      importError,
    },
    true,
  );
  expect(reply.files).toEqual([
    { name: "preview.png", attachment: Buffer.from(preview.image.bytes) },
  ]);
  expect(reply.components).toBeUndefined();
  const embed = reply.embeds?.[0];
  expect(embed).toMatchObject({
    description: importError,
    image: { url: "attachment://preview.png" },
    title: "❌ Cannot import this emote",
    fields: [
      { name: "Original 7TV name", value: preview.originalName },
      { name: "7TV emote", value: `[Open on 7TV](${preview.emoteUrl})` },
    ],
  });
});

function selectOf(reply: ReturnType<typeof DiscordJsEmoteAddInteraction.previewReply>) {
  const row = reply.components?.[1];
  if (!(row instanceof ActionRowBuilder)) throw new Error("Expected the crop select row");
  const [select] = row.toJSON().components;
  if (select?.type !== ComponentType.StringSelect || !("options" in select))
    throw new Error("Expected a crop select");
  const options: APISelectMenuOption[] = select.options;
  return { custom_id: select.custom_id, options };
}

function selection(values: string[], customId = "emote-add:preview-id:frame") {
  const update = mock(async (_options: InteractionEditReplyOptions) => noOp());
  const editReply = mock(async (_options: InteractionEditReplyOptions) => noOp());
  const interaction = DiscordJsEmoteAddInteraction.from({
    customId,
    values,
    isButton: () => false,
    isStringSelectMenu: () => true,
    isModalSubmit: () => false,
    appPermissions: new PermissionsBitField(PermissionFlagsBits.EmbedLinks),
    update,
    editReply,
  } as unknown as Interaction);
  return { interaction, update, editReply };
}

test.each([
  { axis: "horizontal", labels: ["1 · left edge", "2", "3 · center", "4", "5 · right edge"] },
  { axis: "vertical", labels: ["1 · top edge", "2", "3 · center", "4", "5 · bottom edge"] },
] as const)(
  "a $axis crop select names its positions and marks the current one",
  ({ axis, labels }) => {
    const reply = DiscordJsEmoteAddInteraction.previewReply(
      { ...preview, crop: { sheet, axis, choices: 5, selected: 3 } },
      true,
    );
    const select = selectOf(reply);
    expect(select.custom_id).toBe("emote-add:preview-id:frame");
    expect(select.options.map((option) => option.label)).toEqual(["Full frame", ...labels]);
    expect(select.options.map((option) => option.value)).toEqual([
      "full-frame",
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(select.options.filter((option) => option.default).map((option) => option.label)).toEqual(
      ["4"],
    );
  },
);

test("a short travel numbers fewer positions, with edges at both ends", () => {
  const reply = DiscordJsEmoteAddInteraction.previewReply(
    { ...preview, crop: { sheet, axis: "horizontal", choices: 3, selected: "full-frame" } },
    true,
  );
  const select = selectOf(reply);
  expect(select.options.map((option) => option.label)).toEqual([
    "Full frame",
    "1 · left edge",
    "2",
    "3 · right edge",
  ]);
  expect(select.options.find((option) => option.default)?.value).toBe("full-frame");
});

test.each([true, false])(
  "a croppable preview attaches the sheet and shows it as a second embed only with Embed Links (%s)",
  (hasEmbedLinks) => {
    const reply = DiscordJsEmoteAddInteraction.previewReply(
      { ...preview, crop: { sheet, axis: "horizontal", choices: 5, selected: "full-frame" } },
      hasEmbedLinks,
    );
    expect(reply.files).toEqual([
      { name: "preview.gif", attachment: Buffer.from(preview.image.bytes) },
      { name: "crop-sheet.png", attachment: Buffer.from(sheet.bytes) },
    ]);
    if (hasEmbedLinks) {
      expect(reply.embeds).toHaveLength(2);
      expect(reply.embeds?.[1]).toMatchObject({ image: { url: "attachment://crop-sheet.png" } });
    } else {
      expect(reply.embeds).toBeUndefined();
    }
  },
);

test("a croppable preview without a sheet still offers the select, with one embed and one file", () => {
  const reply = DiscordJsEmoteAddInteraction.previewReply(
    { ...preview, crop: { axis: "horizontal", choices: 5, selected: "full-frame" } },
    true,
  );
  expect(reply.embeds).toHaveLength(1);
  expect(reply.files).toEqual([
    { name: "preview.gif", attachment: Buffer.from(preview.image.bytes) },
  ]);
  expect(selectOf(reply).options).toHaveLength(6);
});

test("an animated sheet is attached and shown as a GIF", () => {
  const animatedSheet = { bytes: new Uint8Array([4, 5]), animated: true };
  const reply = DiscordJsEmoteAddInteraction.previewReply(
    {
      ...preview,
      crop: { sheet: animatedSheet, axis: "horizontal", choices: 5, selected: "full-frame" },
    },
    true,
  );
  expect(reply.files?.[1]).toEqual({
    name: "crop-sheet.gif",
    attachment: Buffer.from(animatedSheet.bytes),
  });
  expect(reply.embeds?.[1]).toMatchObject({ image: { url: "attachment://crop-sheet.gif" } });
});

test("a preview that cannot be cropped has one embed, one file and no select", () => {
  const reply = DiscordJsEmoteAddInteraction.previewReply(preview, true);
  expect(reply.embeds).toHaveLength(1);
  expect(reply.files).toHaveLength(1);
  expect(reply.components).toHaveLength(1);
});

test.each([
  { values: ["full-frame"], choice: "full-frame" },
  { values: ["0"], choice: 0 },
  { values: ["4"], choice: 4 },
] as const)("the select value $values becomes the frame action", ({ values, choice }) => {
  expect(selection([...values]).interaction?.action).toEqual({ kind: "frame", choice });
});

test.each([["5"], ["-1"], ["1.5"], ["abc"], [""], ["constructor"], []])(
  "the select value %p is not a crop position",
  (...values) => {
    expect(selection(values.flat()).interaction).toBeNull();
  },
);

test("a select with another kind of custom ID is not a preview action", () => {
  expect(selection(["0"], "emote-add:preview-id:add").interaction).toBeNull();
  expect(selection(["0"], "other:preview-id:frame").interaction).toBeNull();
});

test("a pick edits the same private reply with the new preview, sheet and controls", async () => {
  const { interaction, update, editReply } = selection(["2"]);
  await interaction?.showPreviewUpdating();
  const cropped = { bytes: new Uint8Array([4, 5]), animated: true };
  await interaction?.updatePreview({
    kind: "emote-add-preview",
    preview: {
      kind: "blocked",
      id: "new-preview-id",
      emoteUrl: preview.emoteUrl,
      originalName: preview.originalName,
      image: cropped,
      crop: { sheet, axis: "horizontal", choices: 5, selected: 2 },
      importError: "This image cannot be imported.",
    },
  });
  expect(update.mock.calls).toEqual([[{ content: "Updating crop preview…", components: [] }]]);
  const edited = editReply.mock.calls[0]?.[0];
  expect(edited?.content).toBe("");
  expect(edited?.attachments).toEqual([]);
  expect(edited?.files).toEqual([
    { name: "preview.gif", attachment: Buffer.from(cropped.bytes) },
    { name: "crop-sheet.png", attachment: Buffer.from(sheet.bytes) },
  ]);
  const controls = edited?.components?.[0];
  if (!(controls instanceof ActionRowBuilder)) throw new Error("Expected blocked preview controls");
  expect(controls.toJSON().components).toMatchObject([
    { label: "Cancel", custom_id: "emote-add:new-preview-id:cancel" },
  ]);
  const row = edited?.components?.[1];
  if (!(row instanceof ActionRowBuilder)) throw new Error("Expected the crop select");
  expect(row.toJSON().components[0]).toMatchObject({
    custom_id: "emote-add:new-preview-id:frame",
  });
});

test("the Choose name button opens a prefilled modal, and its submission routes to the same preview", async () => {
  const row = DiscordJsEmoteAddInteraction.previewReply(preview, true).components?.[0];
  if (!(row instanceof ActionRowBuilder)) throw new Error("Expected emote preview buttons");
  const button = row.toJSON().components[1];
  const showModal = mock(async (_modal: ModalBuilder) => noOp());
  const chooseName = DiscordJsEmoteAddInteraction.from({
    customId: "custom_id" in button ? button.custom_id : undefined,
    isButton: () => true,
    showModal,
  } as unknown as Interaction);
  await chooseName?.showNameForm(preview.originalName);
  const [modal] = defined(showModal.mock.calls[0]);
  const form = modal.toJSON();
  const label = form.components[0];
  if (label?.type !== ComponentType.Label || label.component.type !== ComponentType.TextInput) {
    throw new Error("Expected the emote name input");
  }
  expect(label.component.value).toBe(preview.originalName);

  const getTextInputValue = mock((_id: string) => "poggers");
  const reply = mock(async (_options: InteractionReplyOptions) => noOp());
  const submission = DiscordJsEmoteAddInteraction.from({
    customId: form.custom_id,
    appPermissions: new PermissionsBitField(PermissionFlagsBits.EmbedLinks),
    isButton: () => false,
    isModalSubmit: () => true,
    fields: { getTextInputValue },
    reply,
  } as unknown as Interaction);
  expect(getTextInputValue).toHaveBeenCalledWith(label.component.custom_id);
  expect(submission?.previewId).toBe(preview.id);
  expect(submission?.action).toEqual({ kind: "submit", name: "poggers" });
  const expired = {
    title: "❌ Couldn't complete that",
    description: "This emote preview is no longer active.",
  };
  await submission?.reply(expired);
  expect(reply).toHaveBeenCalledWith({ embeds: [expired], flags: MessageFlags.Ephemeral });
});
