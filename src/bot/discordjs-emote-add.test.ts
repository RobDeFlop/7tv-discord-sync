import { expect, mock, test } from "bun:test";
import {
  ActionRowBuilder,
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
  const kinds: EmoteAddButtonKind[] = [
    "replace",
    "add",
    "name",
    "cancel",
    "square-crop",
    "full-frame",
    "nudge-left",
    "nudge-right",
    "nudge-up",
    "nudge-down",
  ];
  expect(kinds.map((kind) => route(`emote-add:p1:${kind}`)?.action.kind)).toEqual(kinds);
  for (const kind of ["submit", "constructor", "toString", "bogus", ""])
    expect(route(`emote-add:p1:${kind}`)).toBeNull();
  expect(route("emote-add:p1")).toBeNull();
});

test("a cropped Managed Emote requires an explicit replacement button, not Add or Choose name", () => {
  const reply = DiscordJsEmoteAddInteraction.previewReply(
    {
      ...preview,
      replacementLabel: "Delete and replace WOAH",
      framingToggle: "full-frame",
    },
    true,
  );
  const row = reply.components?.[0];
  if (!(row instanceof ActionRowBuilder)) throw new Error("Missing replacement buttons");
  expect(row.toJSON().components).toMatchObject([
    { label: "Delete and replace WOAH", custom_id: "emote-add:preview-id:replace" },
    { label: "Keep full frame" },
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

test("framing edits replace the private attachment and controls, including when a crop is oversized", async () => {
  const original = DiscordJsEmoteAddInteraction.previewReply(
    { ...preview, framingToggle: "square-crop" },
    false,
  );
  expect(original.files).toEqual([
    { name: "preview.gif", attachment: Buffer.from(preview.image.bytes) },
  ]);
  const row = original.components?.[0];
  if (!(row instanceof ActionRowBuilder)) throw new Error("Expected emote preview buttons");
  const button = row
    .toJSON()
    .components.find((component) => "label" in component && component.label === "Crop to square");
  const editReply = mock(async (_options: InteractionEditReplyOptions) => noOp());
  const update = mock(async (_options: InteractionEditReplyOptions) => noOp());
  const toggle = DiscordJsEmoteAddInteraction.from({
    isButton: () => true,
    customId: button && "custom_id" in button ? button.custom_id : undefined,
    appPermissions: new PermissionsBitField(PermissionFlagsBits.EmbedLinks),
    update,
    editReply,
  } as unknown as Interaction);
  expect(toggle?.action.kind).toBe("square-crop");
  await toggle?.showPreviewUpdating();
  const cropped = { bytes: new Uint8Array([4, 5]), animated: true };
  await toggle?.updatePreview({
    kind: "emote-add-preview",
    preview: {
      kind: "blocked",
      id: "new-preview-id",
      emoteUrl: preview.emoteUrl,
      originalName: preview.originalName,
      image: cropped,
      framingToggle: "full-frame",
      importError: "This image cannot be imported.",
    },
  });
  expect(update.mock.calls).toEqual([[{ content: "Updating crop preview…", components: [] }]]);
  const edited = editReply.mock.calls[0]?.[0];
  expect(edited?.content).toBe("");
  expect(edited?.attachments).toEqual([]);
  expect(edited?.files).toEqual([{ name: "preview.gif", attachment: Buffer.from(cropped.bytes) }]);
  const controls = edited?.components?.[0];
  if (!(controls instanceof ActionRowBuilder)) throw new Error("Expected blocked preview controls");
  expect(controls.toJSON().components).toMatchObject([
    { label: "Keep full frame", custom_id: "emote-add:new-preview-id:full-frame" },
    { label: "Cancel", custom_id: "emote-add:new-preview-id:cancel" },
  ]);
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

test.each([
  { nudges: ["nudge-left", "nudge-right"], labels: ["Nudge left", "Nudge right"] },
  { nudges: ["nudge-up", "nudge-down"], labels: ["Nudge up", "Nudge down"] },
] as const)(
  "square-crop previews route the directional controls in their own button row: $labels",
  ({ nudges, labels }) => {
    const { components, files } = DiscordJsEmoteAddInteraction.previewReply(
      { ...preview, framingToggle: "full-frame", nudges },
      false,
    );
    expect(files).toEqual([{ name: "preview.gif", attachment: Buffer.from(preview.image.bytes) }]);
    expect(components).toHaveLength(2);
    const row = components?.[1];
    if (!(row instanceof ActionRowBuilder)) throw new Error("Expected a nudge row");
    const buttons = row.toJSON().components;
    expect(buttons).toMatchObject(labels.map((label) => ({ label })));
    expect(
      buttons.map(
        (button) =>
          DiscordJsEmoteAddInteraction.from({
            customId: "custom_id" in button ? button.custom_id : undefined,
            isButton: () => true,
          } as unknown as Interaction)?.action.kind,
      ),
    ).toEqual([...nudges]);
  },
);
