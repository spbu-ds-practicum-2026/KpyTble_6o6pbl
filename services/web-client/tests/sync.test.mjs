import assert from "node:assert/strict";
import test from "node:test";
import { playbackChange, positionAt, selectRoomState, StateRequest } from "../src/realtime/stateSync.ts";
import { ChatSync, CHAT_TAIL_INTERVAL_MS } from "../src/room/chatSync.ts";
import { userErrorMessage } from "../src/api/userError.ts";

test("user-facing errors explain connection, permissions, and invalid video links", () => {
  assert.match(userErrorMessage("HEARTBEAT_TIMEOUT"), /подключиться снова/);
  assert.match(userErrorMessage("host_only_mode"), /ведущий/);
  assert.match(userErrorMessage("invalid_video_url"), /Rutube/);
  assert.match(userErrorMessage("HTTP_ERROR", 404), /приглашения/);
  assert.equal(userErrorMessage("INTERNAL_STACK_TRACE"), "Что-то пошло не так. Попробуйте ещё раз.");
});

const state = (stateVersion, positionSeconds, videoId = `v${stateVersion}`) => ({
  stateVersion, currentVideoId: videoId, queue: [videoId],
  playback: { videoId, positionSeconds, isPlaying: true }
});
const message = (messageSeq) => ({ messageSeq, messageId: `m${messageSeq}`, text: `#${messageSeq}` });
const page = (afterSeq, sequences, hasMore = false) => ({
  type: "chatMessages", afterSeq, messages: sequences.map(message), hasMore,
  messageSeq: sequences.at(-1) ?? afterSeq
});

test("rapid server play → pause → seek are distinct from periodic drift correction", () => {
  const sample = (stateVersion, isPlaying, positionSeconds, sampledAt) =>
    ({ stateVersion, isPlaying, positionSeconds, sampledAt });
  const start = sample(10, false, 0, 0);
  const play = sample(11, true, 0, 100);
  const pause = sample(12, false, 0.3, 400);
  const seek = sample(13, false, 30, 500);
  assert.deepEqual(playbackChange(start, play), { transport: true, seek: false });
  assert.deepEqual(playbackChange(play, pause), { transport: true, seek: false });
  assert.deepEqual(playbackChange(pause, seek), { transport: false, seek: true });
  assert.deepEqual(playbackChange(seek, sample(13, false, 40, 600)), { transport: false, seek: false });
  assert.deepEqual(playbackChange(play, sample(12, true, 0.3, 400)), { transport: false, seek: false });
});

test("late state-A and same-version broadcast do not consume state-B", () => {
  const request = new StateRequest();
  const current = state(10, 8);
  request.start("A", 0);
  request.start("B", 1000);
  assert.equal(selectRoomState(current, state(10, 40), false), null);
  assert.equal(request.accept("A", 1100), null);
  assert.equal(request.accept("B", 1200), 1100);
  assert.equal(selectRoomState(current, state(10, 20), true).playback.positionSeconds, 20);
  assert.equal(request.accept("B", 1300), null);
  request.start("C", 2000);
  assert.equal(request.accept("C", 2501), null);
});

test("10 → 12 → 11 → 12: no rollback; measured equal version changes position only", () => {
  let current = selectRoomState(state(0, 0), state(10, 10), false);
  assert.equal(current.stateVersion, 10);
  current = selectRoomState(current, state(12, 12), false);
  assert.equal(current.currentVideoId, "v12");
  assert.equal(selectRoomState(current, state(11, 0), false), null);
  const last = selectRoomState(current, { ...state(12, 30), queue: ["other"] }, true);
  assert.equal(last.playback.positionSeconds, 30);
  assert.equal(last.queue, current.queue);
  assert.equal(last.currentVideoId, "v12");
  assert.equal(positionAt(30, true, 2000, 1900), 29.9);
  assert.equal(positionAt(30, false, 2000, 3000), 30);
});

test("tail check recovers #11 without a #12 broadcast", () => {
  const chat = new ChatSync();
  chat.reset(10);
  assert.equal(CHAT_TAIL_INTERVAL_MS, 2000);
  chat.request((after) => assert.equal(after, 10), 0);
  chat.request(() => assert.fail("another page is already in flight"), 1000);
  chat.request((after) => assert.equal(after, 10), 2000); // retry a lost tail response
  chat.receivePage(page(10, [11]));
  chat.receive(message(11));
  assert.deepEqual(chat.messages.map((item) => item.messageSeq), [11]);
});

test("gap, paging and live events advance only the contiguous cursor", () => {
  const chat = new ChatSync();
  chat.reset(10);
  chat.receive(message(12));
  assert.equal(chat.gap, 11);
  chat.request((after) => assert.equal(after, 10));
  chat.receive(message(11)); // cursor advances while the request is in flight
  assert.equal(chat.receivePage(page(10, [11, 12, 13], true)), true);
  chat.request((after) => assert.equal(after, 13));
  chat.receivePage(page(13, [14]));
  assert.deepEqual(chat.messages.map((item) => item.messageSeq), [11, 12, 13, 14]);
});

test("lost chat confirmation: retry same command after reconnect; old message stays hidden", () => {
  const chat = new ChatSync();
  chat.reset(10);
  chat.startSend("original", () => "cmd-A");
  chat.reset(null);
  chat.retrySend(() => assert.fail("cannot retry before chat is initialized"));
  chat.receive(message(11));
  chat.reset(11);
  chat.retrySend((text, id) => assert.deepEqual([text, id], ["original", "cmd-A"]));
  chat.receive(message(11));
  chat.confirm("foreign", 11);
  assert.equal(chat.pending.id, "cmd-A");
  chat.confirm("cmd-A", 11);
  assert.equal(chat.pending, null);
  assert.deepEqual(chat.messages, []);
  chat.startSend("next", () => "cmd-B");
  chat.receive(message(12));
  assert.equal(chat.pending.id, "cmd-B", "broadcast alone cannot confirm a send");
  chat.confirm("cmd-B", 12);
  assert.equal(chat.pending, null);
  chat.startSend("gap", () => "cmd-C");
  chat.confirm("cmd-C", 14);
  chat.receive(message(14));
  assert.equal(chat.pending.id, "cmd-C", "confirmation alone cannot skip a gap");
  chat.receive(message(13));
  assert.equal(chat.pending, null);
});
