import { expect, test } from "@playwright/test";
import { WebSocket, WebSocketServer } from "ws";
import { performance } from "node:perf_hooks";
import { traceFrame, type Frame } from "../shared/mock-websocket";
import { assertRoom, journal, prepareRoom, snapshot } from "./fixtures";

test("2.13 recovers a dropped broadcast on the existing socket within 1.5 s", async ({ browser }, info) => {
  const log = journal(info);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  const context = await browser.newContext({ baseURL: info.project.use.baseURL });
  let state = snapshot(10, ["A", "B"]);
  const commands: Frame[] = [];
  const viewerRequests: Frame[] = [];
  const viewerPongs: unknown[] = [];
  let viewerConnections = 0;
  let viewerCloses = 0;
  let droppedBroadcasts = 0;
  let withheldReplies = 0;
  let recoveryRequest: unknown;
  let recoveryReply: unknown;
  let deliverReplies = false;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing stand port");
    const url = `ws://127.0.0.1:${address.port}/test-room`;
    server.on("connection", socket => {
      let initialized = false;
      socket.on("message", raw => {
        const frame = JSON.parse(raw.toString()) as Frame;
        if (frame.type === "getState") {
          socket.send(JSON.stringify({ type: "sendState", requestId: frame.requestId, state,
            ...(!initialized ? { initialMessageSeq: 0 } : {}) }));
          initialized = true;
        } else if (frame.type === "removeVideo" && frame.token === "token-host") {
          commands.push(frame);
          log.log("host:remove-video", traceFrame(frame));
          if ((frame.payload as { video_id?: string })?.video_id !== "A") return;
          state = snapshot(state.state_version + 1, ["B"], 0);
          for (const peer of server.clients) peer.send(JSON.stringify({ type: "sendState", state }));
        }
      });
    });

    const host = await context.newPage();
    const viewer = await context.newPage();
    for (const [page, participant] of [[host, "host"], [viewer, "viewer"]] as const) {
      await prepareRoom(page, participant);
      const observing = participant === "viewer";
      await page.routeWebSocket(/\/ws(?:\?.*)?$/, socket => {
      const upstream = new WebSocket(url);
      if (observing) log.log("viewer:socket-open", { count: ++viewerConnections });
      let closed = false;
      const markClosed = () => { if (!closed && observing) viewerCloses++; closed = true; };
      socket.onClose(() => { markClosed(); if (upstream.readyState === WebSocket.OPEN) upstream.close(); });
      upstream.on("open", () => { if (closed) upstream.close(); });
      upstream.on("error", error => { log.log("stand:error", error.message); });
      upstream.on("close", () => { markClosed(); socket.close(); });
      socket.onMessage(raw => {
        const forward = () => { if (!closed) upstream.send(raw); };
        if (upstream.readyState === WebSocket.CONNECTING) upstream.once("open", forward);
        else if (upstream.readyState === WebSocket.OPEN) forward();
        if (!observing) return;
        const frame = JSON.parse(raw.toString()) as Frame;
        if (frame.type === "getState") {
          viewerRequests.push(frame);
          if (deliverReplies) recoveryRequest ??= frame.requestId;
        }
        if (frame.type === "pong") viewerPongs.push(frame.pigId);
        log.log("viewer:out", traceFrame(frame));
      });
      upstream.on("message", raw => {
        if (closed) return;
        const text = raw.toString();
        if (!observing) { socket.send(text); return; }
        const frame = JSON.parse(text) as Frame;
        const version = traceFrame(frame).version;
        if (frame.type === "sendState" && version === 11) {
          if (!frame.requestId) {
            droppedBroadcasts++;
            log.log("viewer:drop-broadcast", traceFrame(frame));
            return;
          }
          if (!deliverReplies) {
            withheldReplies++;
            log.log("viewer:discard-withheld-reply", traceFrame(frame));
            return;
          }
          recoveryReply ??= frame.requestId;
        }
        log.log("viewer:in", traceFrame(frame));
        socket.send(text);
      });
      });
    }

    await Promise.all([host.goto("/"), viewer.goto("/")]);
    await Promise.all([assertRoom(host, ["A", "B"]), assertRoom(viewer, ["A", "B"])]);
    const connectionsBeforeRecovery = viewerConnections;
    const closesBeforeRecovery = viewerCloses;
    await host.locator(".queue-card--current").getByRole("button", { name: "Удалить видео из очереди" }).click();
    await assertRoom(host, ["B"]);
    await expect.poll(() => withheldReplies).toBeGreaterThan(0);
    for (const socket of server.clients) socket.send(JSON.stringify({ type: "pig", pigId: "during-loss" }));
    await expect.poll(() => viewerPongs).toContain("during-loss");
    await assertRoom(viewer, ["A", "B"]);
    log.log("diverged", { host: { version: 11, queue: ["B"], current: "B" }, viewer: { version: 10, queue: ["A", "B"], current: "A" } });

    const resumedAt = performance.now();
    deliverReplies = true;
    log.log("delivery-resumed");
    await viewer.waitForFunction(() =>
      document.querySelector(".queue-card--current .queue-card__title")?.getAttribute("href") === "https://rutube.ru/video/test-B/",
    undefined, { timeout: 1500 });
    const elapsedMs = performance.now() - resumedAt;
    expect(elapsedMs).toBeLessThanOrEqual(1500);
    await assertRoom(viewer, ["B"]);
    expect(typeof recoveryRequest).toBe("string");
    expect(recoveryReply).toBe(recoveryRequest);
    expect(viewerConnections).toBe(connectionsBeforeRecovery);
    expect(viewerCloses).toBe(closesBeforeRecovery);
    expect(droppedBroadcasts).toBe(1);
    expect(commands).toHaveLength(1);
    expect(commands[0].payload).toEqual({ video_id: "A" });
    expect(viewerRequests.length).toBeGreaterThanOrEqual(3);
    log.log("recovered", { elapsedMs: Math.round(elapsedMs), requestId: recoveryReply, version: 11, queue: ["B"], current: "B", reconnects: viewerConnections - connectionsBeforeRecovery, droppedBroadcasts });
  } finally {
    await context.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await log.attach();
  }
});
