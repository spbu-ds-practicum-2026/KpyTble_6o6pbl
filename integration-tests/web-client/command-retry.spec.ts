import { expect, test } from "@playwright/test";
import { mockWebSocket } from "../shared/mock-websocket";
import { assertRoom, journal, prepareRoom, snapshot } from "./fixtures";

test("2.1 retries an unconfirmed nextVideo on the same socket with the same ID", async ({ page }, info) => {
  const log = journal(info);
  try {
    await prepareRoom(page);
    const ws = await mockWebSocket(page, log.log);
    await page.goto("/");
    await ws.waitFor("getState");
    ws.send({ type: "sendState", state: snapshot(10, ["A", "B", "C"]) });
    await assertRoom(page, ["A", "B", "C"]);
    const connectionCount = ws.connections.length;
    await page.getByRole("button", { name: "Следующее" }).click();
    const first = await ws.waitFor("nextVideo");
    expect(first.commandId).toEqual(expect.any(String));

    // The stand applies nextVideo once and broadcasts, but loses its confirmation.
    const applied = { ...snapshot(11, ["A", "B", "C"]), current_video_id: "B", playback: snapshot(11, ["B"], 0).playback };
    ws.send({ type: "sendState", state: applied });
    await expect(page.locator(".queue-card--current .queue-card__title")).toHaveAttribute("href", "https://rutube.ru/video/test-B/");
    const received = () => ws.received.filter(frame => frame.type === "nextVideo");
    await expect.poll(received, { timeout: 8000 }).toEqual([first, first]);
    ws.send({ type: "commandConfirm", commandId: first.commandId, duplicate: true, state: applied });
    // A matching confirmation must stop retries; a broadcast alone did not.
    await page.waitForTimeout(5200);
    expect(received()).toHaveLength(2);
    expect(ws.connections).toHaveLength(connectionCount);
    await expect(page.locator(".queue-card--current .queue-card__title")).toHaveAttribute("href", "https://rutube.ru/video/test-B/");
    log.log("verified", { commandId: first.commandId, attempts: 2, current: "B", reconnects: 0 });
  } finally { await log.attach(); }
});

test("2.2 replays pending commands only after the reconnect snapshot and ignores stale confirmations", async ({ page }, info) => {
  const log = journal(info);
  try {
    await prepareRoom(page);
    const ws = await mockWebSocket(page, log.log);
    await page.goto("/");
    await ws.waitFor("getState");
    ws.send({ type: "sendState", state: snapshot(10, ["A", "B", "C"]) });
    await assertRoom(page, ["A", "B", "C"]);
    const next = page.getByRole("button", { name: "Следующее" });
    await next.click();
    const confirmed = await ws.waitFor("nextVideo");
    const atB = { ...snapshot(11, ["A", "B", "C"]), current_video_id: "B", playback: snapshot(11, ["B"], 0).playback };
    ws.send({ type: "commandConfirm", commandId: confirmed.commandId, state: atB });
    await expect(page.locator(".queue-card--current .queue-card__title")).toHaveAttribute("href", "https://rutube.ru/video/test-B/");
    await next.click();
    const pending = await ws.waitFor("nextVideo", ws.received.indexOf(confirmed) + 1);
    expect(pending.commandId).not.toBe(confirmed.commandId);
    const mark = ws.received.length;
    ws.connections.at(-1)!.close({ code: 1011 });
    await ws.waitFor("getState", mark);
    expect(ws.received.slice(mark).map(frame => frame.type)).not.toContain("nextVideo");

    // The first reconnect request expires. Neither a late reply nor socket open
    // is enough to release the commands; wait for a timely correlated snapshot.
    const boot = ws.received.slice(mark).find(frame => frame.type === "getState")!;
    const fresh = await ws.waitFor("getState", ws.received.indexOf(boot) + 1);
    ws.send({ type: "sendState", requestId: boot.requestId, state: atB });
    ws.send({ type: "pig", pigId: "before-fresh-state" });
    const barrier = await ws.waitFor("pong", mark);
    expect(ws.received.slice(mark).map(frame => frame.type)).not.toContain("nextVideo");
    ws.send({ type: "sendState", requestId: fresh.requestId, state: snapshot(13, ["C", "A", "B"]) });
    const replay = await ws.waitFor("nextVideo", mark);
    expect(replay).toEqual(pending);
    await assertRoom(page, ["C", "A", "B"]);
    ws.send({ type: "commandConfirm", commandId: replay.commandId, duplicate: true, state: snapshot(12, ["C", "B", "A"]) });
    // A fresh heartbeat serves as a barrier after the stale confirmation.
    ws.send({ type: "pig", pigId: "after-confirm" });
    await ws.waitFor("pong", ws.received.indexOf(barrier) + 1);
    await assertRoom(page, ["C", "A", "B"]);
    expect(ws.received.filter(frame => frame.type === "nextVideo")).toEqual([confirmed, pending, pending]);
    log.log("verified", { commandId: pending.commandId, version: 13, staleConfirmVersion: 12 });
  } finally { await log.attach(); }
});
