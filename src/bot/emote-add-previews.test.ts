import { expect, mock, spyOn, test } from "bun:test";
import type { APIEmbed } from "discord.js";
import { PreparedEmoteUpload, type EmoteAddConfirmation, type EmoteAddPreparation } from "../core/index.ts";
import { DetailedSlashReply } from "./detailed-slash-reply.ts";
import { EmoteAddInteraction, type EmoteAddAction, type EmoteAddPreview } from "./emote-add-interaction.ts";
import { EmoteAddPreviews } from "./emote-add-previews.ts";

class Interaction extends EmoteAddInteraction {
  public readonly reply = mock(async (_embed: APIEmbed) => {});
  public readonly showNameForm = mock(async (_originalName: string) => {});
  public readonly defer = mock(async () => {});
  public readonly showPreviewUpdating = mock(async () => {});
  public readonly updatePreview = mock(async (_reply: EmoteAddPreview | APIEmbed) => {});

  public constructor(
    public readonly previewId: string,
    public readonly action: EmoteAddAction,
    public readonly userId = "admin",
    public readonly serverId = "server",
    public readonly isAdministrator = true,
  ) {
    super();
  }

  public get replyText(): string {
    const embed = this.reply.mock.calls[0]?.[0];
    return embed ? new DetailedSlashReply(embed).text() : "";
  }
}

function setup(croppable?: true) {
  const addEmote = mock(async (): Promise<EmoteAddConfirmation> => ({ changes: [], feedback: [{ level: "info", text: "Added Name." }] }));
  const prepareEmoteCrop = mock(async (): Promise<EmoteAddPreparation> => ({ feedback: { level: "error", text: "No crop" } }));
  const previews = new EmoteAddPreviews({ addEmote, prepareEmoteCrop });
  const emote = { id: "emote", name: "Original Name", animated: false };
  const previewImage = { bytes: new Uint8Array([1, 2, 3]), animated: false };
  const prepared = new PreparedEmoteUpload(emote, "Original_Name", previewImage);
  const reply = previews.open("server", "admin", "search", { emote, previewImage, prepared, slotNotice: "Slot notice", cropWindow: croppable ? { axis: "horizontal", offset: 2, maxOffset: 4 } : undefined });
  if (!("originalName" in reply) || reply.id === undefined) throw new Error("Expected an actionable preview");
  return { addEmote, previews, prepareEmoteCrop, prepared, reply, id: reply.id };
}

test("renders the preview, opens the form, and uses core-supplied retry guidance", async () => {
  const { addEmote, previews, reply, id, prepared } = setup();
  expect(reply).toMatchObject({ originalName: "Original Name", defaultName: "Original_Name", slotNotice: "Slot notice" });
  const form = new Interaction(id, { kind: "name" });
  await previews.handleInteraction(form);
  expect(form.showNameForm).toHaveBeenCalledWith("Original Name");
  const invalid = new Interaction(id, { kind: "submit", name: "Name with spaces" });
  await previews.handleInteraction(invalid);
  expect(invalid.replyText).toContain("2–32 characters");
  expect(addEmote).not.toHaveBeenCalled();
  addEmote.mockResolvedValueOnce({ changes: [], feedback: [{ level: "error", text: "Try another.", retry: "to choose again." }] });
  const submit = new Interaction(id, { kind: "submit", name: "Valid" });
  await previews.handleInteraction(submit);
  expect(submit.defer).toHaveBeenCalledTimes(1);
  expect(addEmote).toHaveBeenCalledWith("server", prepared, "Valid");
  expect(submit.replyText).toContain("Run `/search` again to choose again.");
});

test("only the initiating admin in the same Server can use a preview", async () => {
  const { addEmote, previews, id } = setup();
  const action = { kind: "add" } as const;
  const requests = [new Interaction(id, action, "other"), new Interaction(id, action, "admin", "other"),
    new Interaction(id, action, "admin", "server", false)];
  for (const request of requests) {
    await previews.handleInteraction(request);
    expect(request.defer).not.toHaveBeenCalled();
  }
  expect(addEmote).not.toHaveBeenCalled();
  await previews.handleInteraction(new Interaction(id, action));
  expect(addEmote).toHaveBeenCalledTimes(1);
});

test("expiry invalidates both the Add button and an already opened form", async () => {
  const { addEmote, previews, id } = setup();
  await previews.handleInteraction(new Interaction(id, { kind: "name" }));
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 60_000);
  try {
    for (const action of [{ kind: "add" }, { kind: "submit", name: "Valid" }] as const) {
      const request = new Interaction(id, action);
      await previews.handleInteraction(request);
      expect(request.replyText).toContain("no longer active");
    }
    expect(addEmote).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

test("cancelling a preview also invalidates its naming form", async () => {
  const { addEmote, previews, id } = setup();
  await previews.handleInteraction(new Interaction(id, { kind: "name" }));
  const cancel = new Interaction(id, { kind: "cancel" });
  await previews.handleInteraction(cancel);
  expect(cancel.replyText).toContain("Cancelled");
  const submit = new Interaction(id, { kind: "submit", name: "Valid" });
  await previews.handleInteraction(submit);
  expect(submit.replyText).toContain("no longer active");
  expect(addEmote).not.toHaveBeenCalled();
});

test.each(["add", "submit"] as const)("only %s confirms when it wins a button/form race", async (first) => {
  const { addEmote, previews, id, prepared } = setup();
  const add = new Interaction(id, { kind: "add" });
  const submit = new Interaction(id, { kind: "submit", name: "Valid" });
  const [winner, loser] = first === "add" ? [add, submit] : [submit, add];
  await Promise.all([previews.handleInteraction(winner), previews.handleInteraction(loser)]);
  expect(addEmote).toHaveBeenCalledTimes(1);
  expect(addEmote).toHaveBeenCalledWith("server", prepared, first === "add" ? undefined : "Valid");
  expect(winner.replyText).toContain("Added Name");
  expect(loser.replyText).toContain("no longer active");
});

test("the loading state is shown before rendering and stays until the crop finishes", async () => {
  const { id, previews, prepareEmoteCrop } = setup(true);
  const request = new Interaction(id, { kind: "square-crop" });
  const visible = Promise.withResolvers<void>();
  request.showPreviewUpdating.mockReturnValueOnce(visible.promise);
  const render = Promise.withResolvers<EmoteAddPreparation>();
  prepareEmoteCrop.mockReturnValueOnce(render.promise);

  const update = previews.handleInteraction(request);
  expect(request.showPreviewUpdating).toHaveBeenCalledTimes(1);
  expect(prepareEmoteCrop).not.toHaveBeenCalled();
  visible.resolve();
  await Promise.resolve();
  expect(prepareEmoteCrop).toHaveBeenCalledTimes(1);
  expect(request.updatePreview).not.toHaveBeenCalled();
  render.resolve({ feedback: { level: "error", text: "Cannot prepare this image." } });
  await update;
  expect(request.updatePreview).toHaveBeenCalledTimes(1);
});

test("an oversized crop cannot be approved, but full frame is still available", async () => {
  const { addEmote, id, prepared, previews, prepareEmoteCrop, reply } = setup(true);
  const previewImage = { bytes: new Uint8Array([9]), animated: true };
  prepareEmoteCrop.mockResolvedValueOnce({ emote: prepared.emote, importFailure: "too-large", previewImage });
  const toggle = new Interaction(id, { kind: "square-crop" });
  await previews.handleInteraction(toggle);
  const shown = toggle.updatePreview.mock.calls[0]?.[0];
  if (!shown || !("originalName" in shown) || !shown.id) throw new Error("Expected a blocked crop preview");
  expect(shown).toMatchObject({ importError: expect.stringContaining("256 KB"), framingToggle: "full-frame", image: previewImage });
  for (const action of [{ kind: "add" }, { kind: "submit", name: "Valid" }] as const) {
    const confirm = new Interaction(shown.id, action);
    await previews.handleInteraction(confirm);
    expect(confirm.replyText).toContain("cannot be imported");
  }
  expect(addEmote).not.toHaveBeenCalled();
  const back = new Interaction(shown.id, { kind: "full-frame" });
  await previews.handleInteraction(back);
  expect(back.updatePreview.mock.calls[0]?.[0]).toMatchObject({ image: reply.image, framingToggle: "square-crop" });
});

test.each(["cancel", "expire"] as const)("a cropped preview cannot commit after %s", async (end) => {
  const { addEmote, id, prepared, previews, prepareEmoteCrop } = setup(true);
  const crop = new PreparedEmoteUpload(prepared.emote, prepared.defaultName, prepared.uploadImage, null, false, "square-crop");
  prepareEmoteCrop.mockResolvedValueOnce({ emote: crop.emote, prepared: crop, previewImage: crop.uploadImage });
  const toggle = new Interaction(id, { kind: "square-crop" });
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start + 4 * 60_000);
  try {
    await previews.handleInteraction(toggle);
    const shown = toggle.updatePreview.mock.calls[0]?.[0];
    if (!shown || !("originalName" in shown) || !shown.id) throw new Error("Expected an actionable crop preview");
    await previews.handleInteraction(new Interaction(shown.id, { kind: "name" }));
    if (end === "cancel") await previews.handleInteraction(new Interaction(shown.id, { kind: "cancel" }));
    else clock.mockReturnValue(start + 5 * 60_000 + 1000);
    const submit = new Interaction(shown.id, { kind: "submit", name: "Valid" });
    await previews.handleInteraction(submit);
    expect(submit.replyText).toContain("no longer active");
    expect(addEmote).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

test.each(["add", "submit"] as const)("%s can only confirm the displayed nudge revision", async (kind) => {
  const { addEmote, id, prepared, previews, prepareEmoteCrop } = setup(true);
  const crop = new PreparedEmoteUpload(prepared.emote, prepared.defaultName, prepared.uploadImage, null, false, "square-crop");
  prepareEmoteCrop.mockResolvedValueOnce({ emote: crop.emote, prepared: crop, previewImage: crop.uploadImage,
    cropWindow: { axis: "horizontal", offset: 2, maxOffset: 4 } });
  const toggle = new Interaction(id, { kind: "square-crop" });
  await previews.handleInteraction(toggle);
  const centered = toggle.updatePreview.mock.calls[0]?.[0];
  if (!centered || !("originalName" in centered) || !centered.id) throw new Error("Expected an active crop");
  await previews.handleInteraction(new Interaction(centered.id, { kind: "name" }));

  const render = Promise.withResolvers<EmoteAddPreparation>();
  prepareEmoteCrop.mockReturnValueOnce(render.promise);
  const edited = Promise.withResolvers<void>();
  const editing = Promise.withResolvers<EmoteAddPreview>();
  const nudge = new Interaction(centered.id, { kind: "nudge-right" });
  nudge.updatePreview.mockImplementationOnce(async (reply) => {
    if (!("originalName" in reply)) throw new Error("Expected a nudged crop");
    editing.resolve(reply);
    await edited.promise;
  });
  const update = previews.handleInteraction(nudge);
  const action = kind === "add" ? { kind } : { kind, name: "Valid" } as const;
  for (const staleAction of [{ kind: "nudge-left" }, { kind: "full-frame" }, action] as const) {
    const stale = new Interaction(centered.id, staleAction);
    await previews.handleInteraction(stale);
    expect(stale.replyText).toContain("no longer active");
    expect(stale.updatePreview).not.toHaveBeenCalled();
  }
  expect(prepareEmoteCrop).toHaveBeenCalledTimes(2);
  expect(prepareEmoteCrop).toHaveBeenLastCalledWith("server", crop.emote, { offset: 3 });
  const shifted = new PreparedEmoteUpload(crop.emote, crop.defaultName, { animated: true, bytes: Uint8Array.of(9) }, null, false, { offset: 3 });
  render.resolve({ emote: shifted.emote, prepared: shifted, previewImage: shifted.uploadImage,
    cropWindow: { axis: "horizontal", offset: 3, maxOffset: 4 } });
  const next = await editing.promise;
  if (!next.id) throw new Error("Expected new controls");
  const early = new Interaction(next.id, action);
  await previews.handleInteraction(early);
  expect(early.replyText).toContain("no longer active");
  expect(addEmote).not.toHaveBeenCalled();
  edited.resolve();
  await update;
  expect(nudge.updatePreview).toHaveBeenCalledTimes(1);
  expect(next.image).toEqual(shifted.uploadImage);
  if (kind === "submit") await previews.handleInteraction(new Interaction(next.id, { kind: "name" }));
  await previews.handleInteraction(new Interaction(next.id, action));
  expect(addEmote).toHaveBeenCalledTimes(1);
  expect(addEmote).toHaveBeenCalledWith("server", shifted, kind === "submit" ? "Valid" : undefined);
});
