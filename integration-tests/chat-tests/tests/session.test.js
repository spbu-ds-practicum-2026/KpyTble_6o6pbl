import test from "node:test";
import assert from "node:assert/strict";
import { SessionLease } from "../web/session.js";
import { TestClient } from "../web/client.js";

test("Failed socket/reload reuses same membership until confirmed leave", async () => {
  const values = new Map();
  const storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  let joins = 0;
  const join = async () => { joins++; return { token: "secret", room_id: "r" }; };
  const lease = new SessionLease(storage);
  await lease.acquire("ws://gateway/ws", "invite", "Alice", join);
  const reloaded = new SessionLease(storage);
  await reloaded.acquire("ws://gateway/ws", "invite", "Alice", join);
  assert.equal(joins, 1);
  await assert.rejects(reloaded.acquire("ws://other/ws", "other", "Bob", join), /Сначала выйдите/);
  assert.equal(joins, 1);
  reloaded.release();
  assert.equal(reloaded.current(), null);
});

test("Socket close retains protocol error and logs close code", async () => {
  let socket;
  const records = [];
  const client = new TestClient("Alice", { token: "secret", room_id: "r" }, () => {
    socket = { readyState: 1, close() {}, send() {} };
    setTimeout(() => {
      socket.onmessage({ data: JSON.stringify({ type: "commandConfirm", error: { code: "unauthorized", message: "Invalid session" } }) });
      socket.onclose({ code: 1008, reason: "Policy violation", wasClean: true });
    }, 0);
    return socket;
  }, (...record) => records.push(record), () => {});
  await assert.rejects(client.connect(), /unauthorized/);
  assert.ok(records.some(record => record[1] === "× close" && record[2].code === 1008));
  client.disconnect();
});

test("Cannot claim successful leave when reconnect fails", async () => {
  let released = false;
  const client = new TestClient("Alice", { token: "secret", room_id: "r" }, () => {
    const socket = { readyState: 3, close() {} };
    setTimeout(() => socket.onclose({ code: 1006 }), 0);
    return socket;
  }, () => {}, () => {});
  client.onLeft = () => { released = true; };
  await assert.rejects(client.leave(), /1006/);
  assert.equal(released, false);
});

test("Leave still works when chat is unavailable and state has no initialMessageSeq", async () => {
  let released = false;
  const client = new TestClient("Alice", { token: "secret", room_id: "r" }, () => {
    const socket = { readyState: 1, close() {}, send(raw) {
      const request = JSON.parse(raw);
      const frame = request.type === "getState"
        ? { type: "sendState", state: {} }
        : { type: "commandConfirm", commandId: request.commandId, left: true };
      setTimeout(() => socket.onmessage({ data: JSON.stringify(frame) }), 0);
    } };
    setTimeout(() => socket.onopen(), 0);
    return socket;
  }, () => {}, () => {});
  client.onLeft = () => { released = true; };
  await client.leave();
  assert.equal(released, true);
});
