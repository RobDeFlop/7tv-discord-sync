import { expect, jest, spyOn, test } from "bun:test";
import type { SevenTvChange } from "../../ports/index.ts";
import { SevenTvAdapter } from "./adapter.ts";
import { EventSocket } from "./events.ts";
import { SevenTvFixtures as fx } from "./fixtures.ts";
import { FakeImagePipeline } from "../../testing/fakes.ts";
import { defined } from "../../testing/assert.ts";

class FakeSocket extends EventSocket {
  public sent: unknown[] = [];
  public closed = false;
  public send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  public close() {
    this.closed = true;
  }
  public receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const hello = { op: 1, d: { heartbeat_interval: 45000, session_id: "s" } };

type SetDocument = { emotes: { name: string }[] };
type UserDocument = { connections: ({ emote_set_id: string | null } | null)[] };

function setup() {
  const sets = new Map<string, SetDocument>([[fx.SET_ID, structuredClone(fx.emoteSet)]]);
  const users = new Map<string, UserDocument>([[fx.USER_ID, structuredClone(fx.user)]]);
  const fetchFn = (async (u: string) => {
    const m = /\/(emote-sets|users)\/(\w+)$/.exec(u);
    const hit = m && (m[1] === "users" ? users : sets).get(defined(m[2]));
    return hit ? Response.json(hit) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const sockets: FakeSocket[] = [];
  const adapter = new SevenTvAdapter(new FakeImagePipeline({ ok: false, reason: "unavailable" }), {
    fetch: fetchFn,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    pollIntervalMs: 0,
  });
  const changes: SevenTvChange[] = [];
  return {
    adapter,
    sets,
    users,
    sockets,
    changes,
    listen: () => adapter.subscribe((c) => changes.push(c)),
  };
}

test("subscribes to watched set and user over the EventAPI after hello", async () => {
  const t = setup();
  await t.adapter.getSet(fx.SET_ID);
  await t.adapter.getUser(fx.USER_ID);
  t.listen();
  defined(t.sockets[0]).receive(hello);
  expect(defined(t.sockets[0]).sent).toContainEqual({
    op: 35,
    d: { type: "emote_set.update", condition: { object_id: fx.SET_ID } },
  });
  expect(defined(t.sockets[0]).sent).toContainEqual({
    op: 35,
    d: { type: "user.update", condition: { object_id: fx.USER_ID } },
  });
});

test("a set update dispatch emits set-changed", async () => {
  const t = setup();
  await t.adapter.getSet(fx.SET_ID);
  t.listen();
  defined(t.sockets[0]).receive(hello);
  defined(t.sockets[0]).receive({
    op: 0,
    d: { type: "emote_set.update", body: { id: fx.SET_ID, pushed: [{ key: "emotes", index: 3 }] } },
  });
  expect(t.changes).toEqual([{ type: "set-changed", setId: fx.SET_ID }]);
});

test("a user connections update emits active-set-switched; unrelated user updates do not", async () => {
  const t = setup();
  await t.adapter.getUser(fx.USER_ID);
  t.listen();
  defined(t.sockets[0]).receive(hello);
  defined(t.sockets[0]).receive({
    op: 0,
    d: { type: "user.update", body: { id: fx.USER_ID, updated: [{ key: "avatar_url" }] } },
  });
  expect(t.changes).toEqual([]);
  defined(t.sockets[0]).receive({
    op: 0,
    d: {
      type: "user.update",
      body: { id: fx.USER_ID, updated: [{ key: "connections", nested: true }] },
    },
  });
  expect(t.changes).toEqual([{ type: "active-set-switched", userId: fx.USER_ID }]);
});

test("malformed EventAPI frames and socket errors are logged without dropping later valid updates", async () => {
  const t = setup();
  await t.adapter.getUser(fx.USER_ID);
  const off = t.listen();
  const socket = defined(t.sockets[0]);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    socket.onmessage?.({ data: "malformed {JSON" });
    socket.receive(null);
    socket.receive({ op: 1, d: { heartbeat_interval: "45000" } });
    expect(socket.sent).toEqual([]);
    socket.receive(hello);
    expect(socket.sent).toHaveLength(1);
    socket.receive({ op: 0, d: { type: "user.update", body: { id: fx.USER_ID, updated: {} } } });
    socket.receive({ op: 0, d: { type: "user.update", body: { id: fx.USER_ID, pushed: [null] } } });
    socket.onerror?.(new Error("private body"));
    socket.onerror?.(new Error("another private body"));
    socket.receive({ op: 6, d: { code: 4005, message: "private error text" } });
    expect(t.changes).toEqual([]);
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/seventv_event_invalid operation=decode error=SyntaxError$/)],
      [
        expect.stringMatching(
          /seventv_event_invalid operation=validate_envelope reason=invalid_opcode$/,
        ),
      ],
      [
        expect.stringMatching(
          /seventv_event_invalid operation=validate_hello reason=invalid_heartbeat_interval$/,
        ),
      ],
      [
        expect.stringMatching(
          /seventv_event_invalid operation=validate_dispatch reason=invalid_changes$/,
        ),
      ],
      [expect.stringMatching(/seventv_socket_failed operation=receive error=Error$/)],
      [expect.stringMatching(/seventv_socket_failed operation=server_error code=4005$/)],
    ]);
    socket.receive({
      op: 0,
      d: { type: "user.update", body: { id: fx.USER_ID, updated: [{ key: "connections" }] } },
    });
    expect(t.changes).toEqual([{ type: "active-set-switched", userId: fx.USER_ID }]);
  } finally {
    warn.mockRestore();
    off();
  }
});

test("watching a set after connect subscribes immediately", async () => {
  const t = setup();
  t.listen();
  defined(t.sockets[0]).receive(hello);
  await t.adapter.getSet(fx.SET_ID);
  expect(defined(t.sockets[0]).sent).toHaveLength(1);
});

test("reconnects after a drop and resubscribes", async () => {
  const t = setup();
  await t.adapter.getSet(fx.SET_ID);
  const unsubscribe = t.listen();
  jest.useFakeTimers();
  try {
    const [initialSocket] = t.sockets;
    if (!initialSocket) throw new Error("Expected the initial EventAPI connection");
    initialSocket.receive(hello);
    initialSocket.onclose?.({ code: 4000 });
    jest.advanceTimersByTime(499);
    expect(t.sockets).toHaveLength(1);
    jest.advanceTimersByTime(501);
    expect(t.sockets).toHaveLength(2);
    const [, reconnectedSocket] = t.sockets;
    if (!reconnectedSocket) throw new Error("Expected EventAPI to reconnect");
    expect(reconnectedSocket.sent).toEqual([]);
    reconnectedSocket.receive(hello);
    expect(reconnectedSocket.sent).toEqual([
      {
        op: 35,
        d: { type: "emote_set.update", condition: { object_id: fx.SET_ID } },
      },
    ]);
  } finally {
    unsubscribe();
    jest.useRealTimers();
  }
});

test("does not reconnect after the last listener leaves", async () => {
  const t = setup();
  const off = t.listen();
  off();
  expect(defined(t.sockets[0]).closed).toBe(true);
});

test("polling emits set-changed when contents or aliases differ, once", async () => {
  const t = setup();
  await t.adapter.getSet(fx.SET_ID);
  t.listen();
  await t.adapter.pollOnce();
  expect(t.changes).toEqual([]);
  defined(defined(t.sets.get(fx.SET_ID)).emotes[0]).name = "renamed";
  await t.adapter.pollOnce();
  await t.adapter.pollOnce();
  expect(t.changes).toEqual([{ type: "set-changed", setId: fx.SET_ID }]);
});

test("failed 7TV polls report the operation and continue polling watched objects", async () => {
  const t = setup();
  await t.adapter.getUser(fx.USER_ID);
  await t.adapter.getSet(fx.SET_ID);
  const off = t.listen();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    t.users.set(fx.USER_ID, { ...fx.user, connections: [null] });
    t.sets.set(fx.SET_ID, { ...fx.emoteSet, emotes: [] });
    await t.adapter.pollOnce();
    expect(warn.mock.calls).toEqual([
      [
        expect.stringMatching(
          new RegExp(
            `seventv_poll_failed operation=get_user object=${fx.USER_ID} error=InvalidSevenTvPayloadError$`,
          ),
        ),
      ],
    ]);
    expect(t.changes).toEqual([{ type: "set-changed", setId: fx.SET_ID }]);
    t.users.set(fx.USER_ID, fx.userWithoutSet);
    await t.adapter.pollOnce();
    expect(t.changes).toContainEqual({ type: "active-set-switched", userId: fx.USER_ID });
  } finally {
    warn.mockRestore();
    off();
  }
});

test("polling emits active-set-switched when the user's active set changes", async () => {
  const t = setup();
  await t.adapter.getUser(fx.USER_ID);
  t.listen();
  defined(defined(t.users.get(fx.USER_ID)).connections[1]).emote_set_id =
    "01OTHERSETAAAAAAAAAAAAAAAA";
  await t.adapter.pollOnce();
  expect(t.changes).toEqual([{ type: "active-set-switched", userId: fx.USER_ID }]);
});

test("an event does not make the next poll report the same change again", async () => {
  const t = setup();
  await t.adapter.getSet(fx.SET_ID);
  t.listen();
  defined(t.sockets[0]).receive(hello);
  defined(t.sets.get(fx.SET_ID)).emotes.pop();
  defined(t.sockets[0]).receive({
    op: 0,
    d: { type: "emote_set.update", body: { id: fx.SET_ID } },
  });
  await t.adapter.pollOnce();
  expect(t.changes).toHaveLength(1);
});
