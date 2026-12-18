import { expect, type Page, type WebSocketRoute } from "@playwright/test";

export type Frame = { type: string; [key: string]: unknown };
export type Log = (event: string, data?: unknown) => void;

export function traceFrame(frame: Frame) {
  return {
    type: frame.type, requestId: frame.requestId, commandId: frame.commandId,
    version: (frame.state as { state_version?: number } | undefined)?.state_version,
    pigId: frame.pigId, initialMessageSeq: frame.initialMessageSeq,
    afterSeq: (frame.payload as { afterSeq?: number } | undefined)?.afterSeq
  };
}

/** Install before navigation. No real Gateway is contacted. */
export async function mockWebSocket(page: Page, log: Log = () => {}) {
  const connections: WebSocketRoute[] = [];
  const received: Frame[] = [];
  await page.routeWebSocket(/\/ws(?:\?.*)?$/, socket => {
    connections.push(socket);
    log("ws:open", { count: connections.length });
    socket.onClose((code) => log("ws:close", { code }));
    socket.onMessage(raw => {
      const frame = JSON.parse(raw.toString()) as Frame;
      received.push(frame);
      log("ws:client", traceFrame(frame));
    });
  });
  return {
    connections, received,
    send(frame: Frame, socket = connections.at(-1)) {
      if (!socket) throw new Error("No mock WebSocket connection");
      log("ws:server", traceFrame(frame));
      socket.send(JSON.stringify(frame));
    },
    async waitFor(type: string, after = 0) {
      const find = () => received.slice(after).find(frame => frame.type === type);
      await expect.poll(find, { intervals: [10, 20, 30] }).toBeDefined();
      return find()!;
    }
  };
}
