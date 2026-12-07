import { expect, mock, spyOn, test } from "bun:test";
import type { APIEmbed } from "discord.js";
import type { RequestedEmoteProposal, UploadProposal } from "../core/index.ts";
import { SquareCropWindow, type SyncResult } from "../domain/index.ts";
import { DetailedSlashReply } from "./detailed-slash-reply.ts";
import { EmoteAddInteraction, type EmoteAddAction } from "./emote-add-interaction.ts";
import { EmoteAddPreviews } from "./emote-add-previews.ts";
import type { EmoteAddPreview, SlashReply } from "./slash-request.ts";
import { noOp } from "../testing/fakes.ts";

class Interaction extends EmoteAddInteraction {
  public readonly reply = mock(async (_embed: APIEmbed) => noOp());
  public readonly showNameForm = mock(async (_originalName: string) => noOp());
  public readonly defer = mock(async () => noOp());
  public readonly showPreviewUpdating = mock(async () => noOp());
  public readonly updatePreview = mock(async (_reply: SlashReply) => noOp());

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

function previewOf(reply: SlashReply | undefined, expected: string): EmoteAddPreview {
  if (reply?.kind !== "emote-add-preview") throw new Error(expected);
  return reply.preview;
}

function setup(croppable?: true) {
  const addEmote = mock(
    async (): Promise<SyncResult> => ({
      changes: [],
      feedback: [{ level: "info", text: "Added Name." }],
    }),
  );
  const prepareEmoteCrop = mock(
    async (): Promise<RequestedEmoteProposal> => ({
      kind: "refused",
      feedback: { level: "error", text: "No crop" },
    }),
  );
  const previews = new EmoteAddPreviews({ addEmote, prepareEmoteCrop });
  const emote = { id: "emote", name: "Original Name", animated: false };
  const previewImage = { bytes: new Uint8Array([1, 2, 3]), animated: false };
  const prepared: UploadProposal = {
    kind: "upload",
    emote,
    previewImage,
    defaultName: "Original_Name",
    framing: "full-frame",
    approvedDisplacement: null,
    defaultNameWasSuffixed: false,
    slotNotice: "Slot notice",
    cropWindow: croppable ? new SquareCropWindow("horizontal", 4, 2) : undefined,
    cropSheet: croppable ? { bytes: Uint8Array.of(7), animated: false } : undefined,
  };
  const reply = previewOf(
    previews.open("server", "admin", "emote search", prepared),
    "Expected an actionable preview",
  );
  if (reply.id === undefined) throw new Error("Expected an actionable preview");
  return { addEmote, previews, prepareEmoteCrop, prepared, reply, id: reply.id };
}

test("renders the preview, opens the form, and owns the confirmation failure wording", async () => {
  const { addEmote, previews, reply, id, prepared } = setup();
  expect(reply).toMatchObject({
    originalName: "Original Name",
    defaultName: "Original_Name",
    slotNotice: "Slot notice",
  });
  const form = new Interaction(id, { kind: "name" });
  await previews.handleInteraction(form);
  expect(form.showNameForm).toHaveBeenCalledWith("Original Name");
  const invalid = new Interaction(id, { kind: "submit", name: "Name with spaces" });
  await previews.handleInteraction(invalid);
  expect(invalid.replyText).toContain("2–32 characters");
  expect(addEmote).not.toHaveBeenCalled();
  addEmote.mockResolvedValueOnce({
    changes: [],
    feedback: [{ level: "error", text: "Try another.", reason: "emote-name-taken" }],
  });
  const submit = new Interaction(id, { kind: "submit", name: "Valid" });
  await previews.handleInteraction(submit);
  expect(submit.defer).toHaveBeenCalledTimes(1);
  expect(addEmote).toHaveBeenCalledWith("server", prepared, "Valid");
  expect(submit.replyText).toContain(
    "Try another. Run `/emote search` again and choose another name.",
  );
});

test.each([
  ["emote-name-taken", "Run `/emote search` again and choose another name."],
  ["emote-name-changed", "Run `/emote search` again to review the name."],
  ["emote-promotion-unavailable", "Run `/emote search` again to start over."],
  ["emote-crop-unavailable", "Run `/emote search` again to start over."],
  ["emote-slot-changed", "Run `/emote search` again to review the slot."],
] as const)("a failed confirmation for %s tells the admin how to retry", async (reason, retry) => {
  const { addEmote, previews, id } = setup();
  addEmote.mockResolvedValueOnce({
    changes: [],
    feedback: [{ level: "error", text: "Not added.", reason }],
  });
  const add = new Interaction(id, { kind: "add" });
  await previews.handleInteraction(add);
  expect(add.replyText).toContain(`Not added. ${retry}`);
});

test("feedback without a retry reason is shown as the core wrote it", async () => {
  const { addEmote, previews, id } = setup();
  addEmote.mockResolvedValueOnce({
    changes: [],
    feedback: [{ level: "error", text: "Not added." }],
  });
  const add = new Interaction(id, { kind: "add" });
  await previews.handleInteraction(add);
  expect(add.replyText).toContain("Not added.");
  expect(add.replyText).not.toContain("Not added. Run");
  expect(add.replyText).not.toContain("Run `/emote search` again");
});

test("only the initiating admin in the same Server can use a preview", async () => {
  const { addEmote, previews, id } = setup();
  const action = { kind: "add" } as const;
  const requests = [
    new Interaction(id, action, "other"),
    new Interaction(id, action, "admin", "other"),
    new Interaction(id, action, "admin", "server", false),
  ];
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

test.each(["add", "submit"] as const)(
  "only %s confirms when it wins a button/form race",
  async (first) => {
    const { addEmote, previews, id, prepared } = setup();
    const add = new Interaction(id, { kind: "add" });
    const submit = new Interaction(id, { kind: "submit", name: "Valid" });
    const [winner, loser] = first === "add" ? [add, submit] : [submit, add];
    await Promise.all([previews.handleInteraction(winner), previews.handleInteraction(loser)]);
    expect(addEmote).toHaveBeenCalledTimes(1);
    expect(addEmote).toHaveBeenCalledWith(
      "server",
      prepared,
      first === "add" ? undefined : "Valid",
    );
    expect(winner.replyText).toContain("Added Name");
    expect(loser.replyText).toContain("no longer active");
  },
);

test("the loading state is shown before rendering and stays until the crop finishes", async () => {
  const { id, previews, prepareEmoteCrop } = setup(true);
  const request = new Interaction(id, { kind: "frame", choice: 2 });
  const visible = Promise.withResolvers<void>();
  request.showPreviewUpdating.mockReturnValueOnce(visible.promise);
  const render = Promise.withResolvers<RequestedEmoteProposal>();
  prepareEmoteCrop.mockReturnValueOnce(render.promise);

  const update = previews.handleInteraction(request);
  expect(request.showPreviewUpdating).toHaveBeenCalledTimes(1);
  expect(prepareEmoteCrop).not.toHaveBeenCalled();
  visible.resolve();
  await Promise.resolve();
  expect(prepareEmoteCrop).toHaveBeenCalledTimes(1);
  expect(request.updatePreview).not.toHaveBeenCalled();
  render.resolve({
    kind: "refused",
    feedback: { level: "error", text: "Cannot prepare this image." },
  });
  await update;
  expect(request.updatePreview).toHaveBeenCalledTimes(1);
});

test("an oversized crop cannot be approved, but full frame is still available", async () => {
  const { addEmote, id, prepared, previews, prepareEmoteCrop, reply } = setup(true);
  const previewImage = { bytes: new Uint8Array([9]), animated: true };
  prepareEmoteCrop.mockResolvedValueOnce({
    kind: "not-importable",
    reason: "too-large",
    emote: prepared.emote,
    previewImage,
  });
  const toggle = new Interaction(id, { kind: "frame", choice: 2 });
  await previews.handleInteraction(toggle);
  const shown = previewOf(
    toggle.updatePreview.mock.calls[0]?.[0],
    "Expected a blocked crop preview",
  );
  if (!shown.id) throw new Error("Expected a blocked crop preview");
  expect(shown).toMatchObject({
    importError: expect.stringContaining("256 KB"),
    crop: expect.objectContaining({ choices: 5 }),
    image: previewImage,
  });
  for (const action of [{ kind: "add" }, { kind: "submit", name: "Valid" }] as const) {
    const confirm = new Interaction(shown.id, action);
    await previews.handleInteraction(confirm);
    expect(confirm.replyText).toContain("cannot be imported");
  }
  expect(addEmote).not.toHaveBeenCalled();
  const back = new Interaction(shown.id, { kind: "frame", choice: "full-frame" });
  await previews.handleInteraction(back);
  expect(back.updatePreview.mock.calls[0]?.[0]).toMatchObject({
    kind: "emote-add-preview",
    preview: { image: reply.image, crop: expect.objectContaining({ selected: "full-frame" }) },
  });
});

test.each(["cancel", "expire"] as const)(
  "a cropped preview cannot commit after %s",
  async (end) => {
    const { addEmote, id, prepared, previews, prepareEmoteCrop } = setup(true);
    const crop: UploadProposal = { ...prepared, framing: "square-crop", cropWindow: undefined };
    prepareEmoteCrop.mockResolvedValueOnce(crop);
    const toggle = new Interaction(id, { kind: "frame", choice: 2 });
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start + 4 * 60_000);
    try {
      await previews.handleInteraction(toggle);
      const shown = previewOf(
        toggle.updatePreview.mock.calls[0]?.[0],
        "Expected an actionable crop preview",
      );
      if (!shown.id) throw new Error("Expected an actionable crop preview");
      await previews.handleInteraction(new Interaction(shown.id, { kind: "name" }));
      if (end === "cancel")
        await previews.handleInteraction(new Interaction(shown.id, { kind: "cancel" }));
      else clock.mockReturnValue(start + 5 * 60_000 + 1000);
      const submit = new Interaction(shown.id, { kind: "submit", name: "Valid" });
      await previews.handleInteraction(submit);
      expect(submit.replyText).toContain("no longer active");
      expect(addEmote).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  },
);

test.each(["add", "submit"] as const)(
  "%s can only confirm the displayed crop revision",
  async (kind) => {
    const { addEmote, id, prepared, previews, prepareEmoteCrop } = setup(true);
    const crop: UploadProposal = { ...prepared, framing: "square-crop", cropWindow: undefined };
    prepareEmoteCrop.mockResolvedValueOnce({
      ...crop,
      cropWindow: new SquareCropWindow("horizontal", 4, 2),
    });
    const toggle = new Interaction(id, { kind: "frame", choice: 2 });
    await previews.handleInteraction(toggle);
    const centered = previewOf(toggle.updatePreview.mock.calls[0]?.[0], "Expected an active crop");
    if (!centered.id) throw new Error("Expected an active crop");
    await previews.handleInteraction(new Interaction(centered.id, { kind: "name" }));

    const render = Promise.withResolvers<RequestedEmoteProposal>();
    prepareEmoteCrop.mockReturnValueOnce(render.promise);
    const edited = Promise.withResolvers<void>();
    const editing = Promise.withResolvers<EmoteAddPreview>();
    const pick = new Interaction(centered.id, { kind: "frame", choice: 3 });
    pick.updatePreview.mockImplementationOnce(async (reply) => {
      editing.resolve(previewOf(reply, "Expected a picked crop"));
      await edited.promise;
    });
    const update = previews.handleInteraction(pick);
    const action = kind === "add" ? { kind } : ({ kind, name: "Valid" } as const);
    for (const staleAction of [
      { kind: "frame", choice: 1 },
      { kind: "frame", choice: "full-frame" },
      action,
    ] as const) {
      const stale = new Interaction(centered.id, staleAction);
      await previews.handleInteraction(stale);
      expect(stale.replyText).toContain("no longer active");
      expect(stale.updatePreview).not.toHaveBeenCalled();
    }
    expect(prepareEmoteCrop).toHaveBeenCalledTimes(2);
    expect(prepareEmoteCrop).toHaveBeenLastCalledWith("server", crop.emote, { offset: 3 });
    const shifted: UploadProposal = {
      ...crop,
      previewImage: { animated: true, bytes: Uint8Array.of(9) },
      framing: { offset: 3 },
      cropWindow: new SquareCropWindow("horizontal", 4, 3),
    };
    render.resolve(shifted);
    const next = await editing.promise;
    if (!next.id) throw new Error("Expected new controls");
    const early = new Interaction(next.id, action);
    await previews.handleInteraction(early);
    expect(early.replyText).toContain("no longer active");
    expect(addEmote).not.toHaveBeenCalled();
    edited.resolve();
    await update;
    expect(pick.updatePreview).toHaveBeenCalledTimes(1);
    expect(next.image).toEqual(shifted.previewImage);
    if (kind === "submit")
      await previews.handleInteraction(new Interaction(next.id, { kind: "name" }));
    await previews.handleInteraction(new Interaction(next.id, action));
    expect(addEmote).toHaveBeenCalledTimes(1);
    expect(addEmote).toHaveBeenCalledWith(
      "server",
      shifted,
      kind === "submit" ? "Valid" : undefined,
    );
  },
);

test("picking the last crop previews the far edge of the travel", async () => {
  const { id, prepared, previews, prepareEmoteCrop } = setup(true);
  const far: UploadProposal = {
    ...prepared,
    framing: { offset: 4 },
    cropWindow: new SquareCropWindow("horizontal", 4, 4),
    cropSheet: undefined,
  };
  prepareEmoteCrop.mockResolvedValueOnce(far);
  const pick = new Interaction(id, { kind: "frame", choice: 4 });
  await previews.handleInteraction(pick);
  expect(prepareEmoteCrop).toHaveBeenCalledWith("server", prepared.emote, { offset: 4 });
  const shown = previewOf(pick.updatePreview.mock.calls[0]?.[0], "Expected the picked crop");
  expect(shown.crop).toMatchObject({ choices: 5, selected: 4, sheet: prepared.cropSheet });
});

test("picking full frame restores the first proposal without calling the core", async () => {
  const { id, prepared, previews, prepareEmoteCrop } = setup(true);
  const center: UploadProposal = { ...prepared, framing: { offset: 2 }, cropSheet: undefined };
  prepareEmoteCrop.mockResolvedValueOnce(center);
  const pick = new Interaction(id, { kind: "frame", choice: 2 });
  await previews.handleInteraction(pick);
  const cropped = previewOf(pick.updatePreview.mock.calls[0]?.[0], "Expected the picked crop");
  if (!cropped.id) throw new Error("Expected the picked crop");
  const back = new Interaction(cropped.id, { kind: "frame", choice: "full-frame" });
  await previews.handleInteraction(back);
  expect(prepareEmoteCrop).toHaveBeenCalledTimes(1);
  const restored = previewOf(back.updatePreview.mock.calls[0]?.[0], "Expected full frame");
  expect(restored.image).toEqual(prepared.previewImage);
  expect(restored.crop?.selected).toBe("full-frame");
});

test.each([
  ["the current crop", 2],
  ["full frame at full frame", "full-frame"],
  ["an index beyond the candidates", 5],
] as const)("re-picking %s is refused and keeps the preview", async (_name, choice) => {
  const { id, prepared, previews, prepareEmoteCrop } = setup(true);
  if (choice === 2) {
    prepareEmoteCrop.mockResolvedValueOnce({
      ...prepared,
      framing: { offset: 2 },
      cropWindow: new SquareCropWindow("horizontal", 4, 2),
    });
    const pick = new Interaction(id, { kind: "frame", choice });
    await previews.handleInteraction(pick);
    const shown = previewOf(pick.updatePreview.mock.calls[0]?.[0], "Expected the picked crop");
    if (!shown.id) throw new Error("Expected the picked crop");
    const again = new Interaction(shown.id, { kind: "frame", choice });
    await previews.handleInteraction(again);
    expect(again.replyText).toContain("no longer active");
    expect(again.showPreviewUpdating).not.toHaveBeenCalled();
    const stillActive = new Interaction(shown.id, { kind: "name" });
    await previews.handleInteraction(stillActive);
    expect(stillActive.showNameForm).toHaveBeenCalled();
    return;
  }
  const refused = new Interaction(id, { kind: "frame", choice });
  await previews.handleInteraction(refused);
  expect(refused.replyText).toContain("no longer active");
  expect(refused.showPreviewUpdating).not.toHaveBeenCalled();
  expect(prepareEmoteCrop).not.toHaveBeenCalled();
  const stillActive = new Interaction(id, { kind: "name" });
  await previews.handleInteraction(stillActive);
  expect(stillActive.showNameForm).toHaveBeenCalled();
});

test("a replacement preview keeps the Replace label when a crop is picked", async () => {
  const { id, prepared, previews, prepareEmoteCrop } = setup(true);
  prepareEmoteCrop.mockResolvedValueOnce({
    kind: "replace",
    emote: prepared.emote,
    previewImage: prepared.previewImage,
    defaultName: "WOAH",
    framing: { offset: 3 },
    originalId: "old",
    deleteFirst: false,
    cropWindow: new SquareCropWindow("horizontal", 4, 3),
  });
  const pick = new Interaction(id, { kind: "frame", choice: 3 });
  await previews.handleInteraction(pick);
  const shown = previewOf(pick.updatePreview.mock.calls[0]?.[0], "Expected a replacement preview");
  expect(shown).toMatchObject({ kind: "ready", replacementLabel: "Replace WOAH" });
  expect(shown.crop?.selected).toBe(3);
});

test("a croppable emote whose sheet failed still offers the crop select", () => {
  const { prepared } = setup(true);
  const previews = new EmoteAddPreviews({ addEmote: mock(), prepareEmoteCrop: mock() });
  const shown = previewOf(
    previews.open("server", "admin", "emote add", { ...prepared, cropSheet: undefined }),
    "Expected an actionable preview",
  );
  expect(shown.crop).toEqual({ axis: "horizontal", choices: 5, selected: "full-frame" });
});
