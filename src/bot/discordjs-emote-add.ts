import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type APIEmbed,
  type APIEmbedField,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
  type ButtonInteraction,
  type Interaction,
  type InteractionReplyOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { DetailedSlashReply } from "./detailed-slash-reply.ts";
import { embedCard } from "./embed-style.ts";
import { SquareCropWindow, type ServerId } from "../domain/index.ts";
import {
  EmoteAddInteraction,
  type EmoteAddAction,
  type EmoteAddButtonKind,
} from "./emote-add-interaction.ts";
import type {
  EmoteAddPreview,
  EmoteCropControls,
  EmoteFrameChoice,
  SlashReply,
} from "./slash-request.ts";

type ReplyOptions = Pick<
  InteractionReplyOptions,
  "content" | "allowedMentions" | "embeds" | "files" | "components"
>;

export class DiscordJsEmoteAddInteraction extends EmoteAddInteraction {
  private static readonly PREFIX = "emote-add";
  private static readonly NAME_INPUT = "name";
  /** Button IDs come back from Discord as plain strings. A Record makes the compiler reject a missing or unknown kind. */
  private static readonly BUTTON_KINDS: Record<EmoteAddButtonKind, true> = {
    replace: true,
    add: true,
    name: true,
    cancel: true,
  };
  private static readonly FULL_FRAME_VALUE = "full-frame";
  private static readonly SHEET_FILENAME = "crop-sheet.png";

  private constructor(
    private readonly interaction:
      | ButtonInteraction
      | StringSelectMenuInteraction
      | ModalSubmitInteraction,
    public readonly previewId: string,
    public readonly action: EmoteAddAction,
  ) {
    super();
  }

  public static from(interaction: Interaction): DiscordJsEmoteAddInteraction | null {
    const button = interaction.isButton();
    const modal = !button && interaction.isModalSubmit();
    const select = !button && !modal && interaction.isStringSelectMenu();
    if (!button && !modal && !select) return null;
    const [prefix, id, kind] = interaction.customId.split(":");
    if (prefix !== DiscordJsEmoteAddInteraction.PREFIX || !id) return null;
    if (button && DiscordJsEmoteAddInteraction.isButtonKind(kind)) {
      return new DiscordJsEmoteAddInteraction(interaction, id, { kind });
    }
    if (select && kind === "frame") {
      const choice = DiscordJsEmoteAddInteraction.parseChoice(interaction.values[0]);
      return choice === null
        ? null
        : new DiscordJsEmoteAddInteraction(interaction, id, { kind, choice });
    }
    if (modal && kind === "submit") {
      const name = interaction.fields.getTextInputValue(DiscordJsEmoteAddInteraction.NAME_INPUT);
      return new DiscordJsEmoteAddInteraction(interaction, id, { kind, name });
    }
    return null;
  }

  /** Discord message options for a slash reply; a new reply kind must be rendered here to compile. */
  public static render(reply: SlashReply, hasEmbedLinks: boolean): ReplyOptions {
    switch (reply.kind) {
      case "emote-add-preview":
        return DiscordJsEmoteAddInteraction.previewReply(reply.preview, hasEmbedLinks);
      case "embed":
        return new DetailedSlashReply(reply.embed).render(hasEmbedLinks);
      default: {
        const unreachable: never = reply;
        throw new Error(`Unhandled slash reply: ${JSON.stringify(unreachable)}`);
      }
    }
  }

  public static previewReply(preview: EmoteAddPreview, hasEmbedLinks: boolean): ReplyOptions {
    const { crop } = preview;
    const filename = preview.image.animated ? "preview.gif" : "preview.png";
    const blocked = preview.kind === "blocked";
    const fields: APIEmbedField[] = [
      { name: "Original 7TV name", value: escapeMarkdown(preview.originalName), inline: true },
    ];
    if (preview.kind === "ready" && preview.defaultName !== preview.originalName) {
      fields.push({ name: "Add as", value: escapeMarkdown(preview.defaultName), inline: true });
    }
    fields.push({ name: "7TV emote", value: `[Open on 7TV](${preview.emoteUrl})`, inline: true });
    // The title links to 7TV as well; the field keeps the link in the text fallback.
    const embed = embedCard({
      tone: blocked ? "error" : "info",
      icon: blocked ? undefined : "➕",
      title: blocked
        ? "Cannot import this emote"
        : preview.replacementLabel
          ? "Confirm emoji replacement"
          : "Confirm emote add",
      url: preview.emoteUrl,
      description: preview.kind === "blocked" ? preview.importError : preview.slotNotice,
      fields,
      image: { url: `attachment://${filename}` },
    });
    const reply = {
      ...new DetailedSlashReply(embed).render(hasEmbedLinks),
      ...(hasEmbedLinks && crop?.sheet
        ? {
            embeds: [
              embed,
              embedCard({
                tone: "neutral",
                title: "Crop positions",
                description: `Crops 1 to ${crop.choices}, from left to right.`,
                image: { url: `attachment://${DiscordJsEmoteAddInteraction.SHEET_FILENAME}` },
              }),
            ],
          }
        : {}),
      ...(hasEmbedLinks || crop
        ? { files: [{ attachment: Buffer.from(preview.image.bytes), name: filename }] }
        : {}),
    };
    if (crop?.sheet)
      reply.files?.push({
        attachment: Buffer.from(crop.sheet.bytes),
        name: DiscordJsEmoteAddInteraction.SHEET_FILENAME,
      });
    const { id } = preview;
    if (!id) return reply;
    const buttons = new ActionRowBuilder<ButtonBuilder>();
    if (preview.kind === "ready" && preview.replacementLabel)
      buttons.addComponents(
        new ButtonBuilder()
          .setCustomId(DiscordJsEmoteAddInteraction.customId(id, "replace"))
          .setLabel(preview.replacementLabel)
          .setStyle(ButtonStyle.Danger),
      );
    else if (preview.kind === "ready")
      buttons.addComponents(
        new ButtonBuilder()
          .setCustomId(DiscordJsEmoteAddInteraction.customId(id, "add"))
          .setLabel("Add")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(DiscordJsEmoteAddInteraction.customId(id, "name"))
          .setLabel("Choose name")
          .setStyle(ButtonStyle.Secondary),
      );
    buttons.addComponents(
      new ButtonBuilder()
        .setCustomId(DiscordJsEmoteAddInteraction.customId(id, "cancel"))
        .setLabel("Cancel")
        .setStyle(ButtonStyle.Secondary),
    );
    const components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [buttons];
    if (crop)
      components.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          DiscordJsEmoteAddInteraction.cropSelect(id, crop),
        ),
      );
    return { ...reply, components };
  }

  private static cropSelect(id: string, crop: EmoteCropControls): StringSelectMenuBuilder {
    const [first, last] = crop.axis === "horizontal" ? ["left", "right"] : ["top", "bottom"];
    const labels = Array.from({ length: crop.choices }, (_, index) => {
      const number = index + 1;
      if (index === 0) return `${number} · ${first} edge`;
      if (index === crop.choices - 1) return `${number} · ${last} edge`;
      return crop.choices === SquareCropWindow.CANDIDATE_COUNT &&
        index === Math.floor(crop.choices / 2)
        ? `${number} · center`
        : `${number}`;
    });
    const choices: [EmoteFrameChoice, string][] = [
      ["full-frame", "Full frame"],
      ...labels.map((label, index): [EmoteFrameChoice, string] => [index, label]),
    ];
    return new StringSelectMenuBuilder()
      .setCustomId(DiscordJsEmoteAddInteraction.customId(id, "frame"))
      .setPlaceholder("Choose a crop")
      .addOptions(
        choices.map(([choice, label]) => ({
          label,
          value: String(choice),
          default: choice === crop.selected,
        })),
      );
  }

  private static parseChoice(value: string | undefined): EmoteFrameChoice | null {
    if (value === DiscordJsEmoteAddInteraction.FULL_FRAME_VALUE) return value;
    if (value === undefined || !/^\d+$/.test(value)) return null;
    const index = Number(value);
    return index < SquareCropWindow.CANDIDATE_COUNT ? index : null;
  }

  public get serverId(): ServerId | null {
    return this.interaction.guildId;
  }

  public get userId(): string {
    return this.interaction.user.id;
  }

  public get isAdministrator(): boolean {
    return this.interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
  }

  public async showNameForm(originalName: string): Promise<void> {
    if (!this.interaction.isButton())
      throw new Error("A naming form must be opened from a button.");
    const name = new TextInputBuilder()
      .setCustomId(DiscordJsEmoteAddInteraction.NAME_INPUT)
      .setStyle(TextInputStyle.Short)
      .setValue(originalName)
      .setRequired(true);
    const modal = new ModalBuilder()
      .setCustomId(DiscordJsEmoteAddInteraction.customId(this.previewId, "submit"))
      .setTitle("Choose an emote name")
      .addLabelComponents(new LabelBuilder().setLabel("Emote name").setTextInputComponent(name));
    await this.interaction.showModal(modal);
  }

  public async showPreviewUpdating(): Promise<void> {
    if (!this.interaction.isButton() && !this.interaction.isStringSelectMenu())
      throw new Error("An emote preview must be updated from a button or select.");
    await this.interaction.update({ content: "Updating crop preview…", components: [] });
  }

  public async updatePreview(reply: SlashReply): Promise<void> {
    const hasEmbedLinks = this.interaction.appPermissions.has(PermissionFlagsBits.EmbedLinks);
    const options = DiscordJsEmoteAddInteraction.render(reply, hasEmbedLinks);
    await this.interaction.editReply({
      content: "",
      embeds: [],
      attachments: [],
      components: [],
      ...options,
    });
  }

  public async defer(): Promise<void> {
    await this.interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }

  public async reply(embed: APIEmbed): Promise<void> {
    const options = new DetailedSlashReply(embed).render(
      this.interaction.appPermissions.has(PermissionFlagsBits.EmbedLinks),
    );
    if (this.interaction.deferred) await this.interaction.editReply(options);
    else await this.interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
  }

  private static customId(id: string, kind: EmoteAddAction["kind"]): string {
    return `${DiscordJsEmoteAddInteraction.PREFIX}:${id}:${kind}`;
  }

  private static isButtonKind(kind: string | undefined): kind is EmoteAddButtonKind {
    return kind !== undefined && Object.hasOwn(DiscordJsEmoteAddInteraction.BUTTON_KINDS, kind);
  }
}
