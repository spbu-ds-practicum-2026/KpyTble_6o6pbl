import { expect, test } from "@playwright/test";
import { mockWebSocket } from "../shared/mock-websocket";
import { assertPosition, assertRoom, journal, prepareRoom, snapshot, waitForPlayer } from "./fixtures";

test("2.9 late A and an uncorrelated broadcast do not cancel B", async ({ page }, info) => {
  const log = journal(info);
  try {
    const player = await prepareRoom(page);
    const ws = await mockWebSocket(page, log.log);
    await page.goto("/");
    const boot = await ws.waitFor("getState");
    ws.send({ type: "sendState", state: snapshot(10, ["A"]), initialMessageSeq: 0 });
    await assertRoom(page, ["A"]);
    await waitForPlayer(page, "A");
    const sync = await ws.waitFor("getState", ws.received.length);
    ws.send({ type: "sendState", requestId: sync.requestId, state: snapshot(10, ["A"]) });
    await expect.poll(() => player.seeks.at(-1)).toBe(5);
    const before = player.seeks.length;
    const a = await ws.waitFor("getState", ws.received.indexOf(sync) + 1);
    const b = await ws.waitFor("getState", ws.received.indexOf(a) + 1);
    expect(new Set([boot, sync, a, b].map(request => request.requestId)).size).toBe(4);
    expect(typeof b.requestId).toBe("string");
    ws.send({ type: "sendState", state: snapshot(10, ["A"], 15) });
    ws.send({ type: "sendState", requestId: a.requestId, state: snapshot(10, ["A"], 25) });
    // Give React a paint before checking that neither frame moved the HUD.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await assertPosition(page, "00:05.0");
    ws.send({ type: "sendState", requestId: b.requestId, state: snapshot(10, ["A"], 35) });
    await assertPosition(page, "00:35.0");
    await expect.poll(() => player.seeks.slice(before)).toEqual([35]);
    log.log("verified", { late: a.requestId, applied: b.requestId, iframeSeeks: player.seeks.slice(before) });
  } finally { await log.attach(); }
});

test("2.12 applies 10 → 12 → 12 → 12 and corrects without reloading", async ({ page }, info) => {
  const log = journal(info);
  try {
    const player = await prepareRoom(page);
    const ws = await mockWebSocket(page, log.log);
    await page.goto("/");
    await ws.waitFor("getState");
    ws.send({ type: "sendState", state: snapshot(10, ["A", "B"]), initialMessageSeq: 0 });
    await assertRoom(page, ["A", "B"]);
    log.log("ui:applied", { version: 10, queue: ["A", "B"], current: "A" });
    ws.send({ type: "sendState", state: snapshot(12, ["B", "A"]) });
    await assertRoom(page, ["B", "A"]);
    log.log("ui:applied", { version: 12, queue: ["B", "A"], current: "B" });
    // Initialize the newly mounted iframe at 5 s before measuring a correction.
    await waitForPlayer(page, "B");
    const settle = await ws.waitFor("getState", ws.received.length);
    ws.send({ type: "sendState", requestId: settle.requestId, state: snapshot(12, ["B", "A"]) });
    await expect.poll(() => player.seeks.at(-1)).toBe(5);
    log.log("iframe:baseline", { time: 5 });
    const loads = [...player.loads];
    ws.send({ type: "sendState", state: snapshot(11, ["C"]) });
    await assertRoom(page, ["B", "A"]);
    log.log("ui:applied", { version: 12, queue: ["B", "A"], current: "B", rejected: 11 });
    // Wait out the iframe command echo guard, then answer a fresh request.
    await page.waitForTimeout(1600);
    const wait = await ws.waitFor("getState", ws.received.length);
    ws.send({ type: "sendState", requestId: wait.requestId, state: snapshot(12, ["B", "A"], 27) });
    await assertPosition(page, "00:27.0");
    await expect.poll(() => player.seeks.at(-1)).toBe(27);
    await assertRoom(page, ["B", "A"]);
    expect(player.loads).toEqual(loads);
    log.log("ui:applied", { version: 12, queue: ["B", "A"], current: "B", iframeSeek: 27, reloaded: false });
  } finally { await log.attach(); }
});
