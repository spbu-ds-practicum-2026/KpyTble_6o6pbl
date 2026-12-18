import {
  type ChatMessage,
  type ChatMessagesEvent,
  type CommandConfirmMessage,
  type ConnectionStatus,
  type GatewayError,
  type RoomState,
  type ServerMessage,
  type Session,
  type SettingsPayload,
  normalizeChatMessage,
  normalizeChatMessagesEvent,
  normalizeRoomState
} from "../api/protocol";
import { StateRequest, STATE_INTERVAL_MS } from "./stateSync";

interface RoomSocketCallbacks {
  onStatusChange?: (status: ConnectionStatus) => void;
  onConnected?: () => void;
  onRoomState?: (
    state: RoomState,
    initialMessageSeq?: number,
    sampledAt?: number
  ) => void;
  onChatMessage?: (message: ChatMessage) => void;
  onChatMessages?: (event: ChatMessagesEvent) => void;
  onCommandConfirm?: (confirm: CommandConfirmMessage) => void;
  onError?: (error: GatewayError) => void;
}

interface RoomSocketOptions {
  session: Session;
  callbacks?: RoomSocketCallbacks;
  heartbeatTimeoutMs?: number;
}

const MIN_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 15000;
// Allow the Gateway's normal service timeout (3 s) before retrying.
const COMMAND_ACK_TIMEOUT_MS = 5000;

/**
 * `crypto.randomUUID()` доступен только в безопасном контексте (HTTPS и
 * localhost). Страница по http://192.168.* таким контекстом не является,
 * поэтому для LAN-адреса нужен запасной генератор. Контракту важен только
 * уникальный ID команды, а не формат UUID.
 */
function newCommandId(): string {
  const webCrypto = globalThis.crypto;

  if (typeof webCrypto?.randomUUID === "function") {
    return webCrypto.randomUUID();
  }

  if (typeof webCrypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);

    return Array.from(bytes, (byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("");
  }

  return `${Date.now().toString(16)}-${Math.random()
    .toString(16)
    .slice(2)}-${Math.random().toString(16).slice(2)}`;
}

function getDefaultWsUrl(): string {
  const configuredUrl = import.meta.env.VITE_WS_URL?.trim();

  if (configuredUrl) {
    return configuredUrl;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

export class RoomSocket {
  private readonly session: Session;
  private readonly callbacks: RoomSocketCallbacks;
  private readonly heartbeatTimeoutMs: number;

  private socket: WebSocket | null = null;
  private socketGeneration = 0;
  private manuallyClosed = false;

  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pigTimeoutTimer: number | null = null;

  private readonly stateRequest = new StateRequest();
  private stateTimer: number | null = null;
  private readonly pendingCommands = new Map<string, { wire: string; sentAt: number | null }>();
  private commandTimer: number | null = null;
  private awaitingReplay = false;

  constructor(options: RoomSocketOptions) {
    this.session = options.session;
    this.callbacks = options.callbacks ?? {};
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? 20_000;
  }

  connect(): void {
    if (
      this.socket?.readyState === WebSocket.OPEN ||
      this.socket?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }

    this.manuallyClosed = false;

    this.setStatus(
      this.reconnectAttempt === 0 ? "connecting" : "reconnecting"
    );

    const socket = new WebSocket(getDefaultWsUrl());
    const generation = ++this.socketGeneration;
    this.socket = socket;

    socket.addEventListener("open", () => {
      if (socket !== this.socket || generation !== this.socketGeneration) {
        return;
      }

      this.reconnectAttempt = 0;
      this.setStatus("connected");
      this.resetPigWatchdog();

      this.callbacks.onConnected?.();
      this.getState();
      this.stateTimer = window.setInterval(() => this.getState(), STATE_INTERVAL_MS);
    });

    socket.addEventListener("message", (event) => {
      if (socket !== this.socket || generation !== this.socketGeneration) {
        return;
      }

      this.handleMessage(event.data);
    });

    socket.addEventListener("error", () => {
      if (socket !== this.socket || generation !== this.socketGeneration) return;
      this.callbacks.onError?.({
        code: "WEBSOCKET_ERROR",
        message: "Ошибка WebSocket-соединения"
      });
    });

    socket.addEventListener("close", () => {
      if (socket !== this.socket || generation !== this.socketGeneration) {
        return;
      }

      this.socket = null;
      this.clearPigWatchdog();
      this.clearStatePolling();
      this.clearCommandTimer();
      this.awaitingReplay = this.pendingCommands.size > 0;

      if (this.manuallyClosed) {
        this.setStatus("disconnected");
        return;
      }

      this.scheduleReconnect();
    });
  }

  close(): void {
    this.manuallyClosed = true;
    this.socketGeneration += 1;

    this.clearReconnectTimer();
    this.clearPigWatchdog();
    this.clearStatePolling();
    this.clearCommandTimer();
    this.pendingCommands.clear();
    this.awaitingReplay = false;

    this.socket?.close(1000, "Client closed connection");
    this.socket = null;

    this.setStatus("disconnected");
  }

  reconnect(): void {
    this.socket?.close(4001, "Retry room connection");
  }

  playpause(): string {
    return this.sendCommand("playpause", {});
  }

  nextVideo(): string {
    return this.sendCommand("nextVideo", {});
  }

  seek(positionSeconds: number): string {
    return this.sendCommand("seek", {
      position_seconds: positionSeconds
    });
  }

  addVideo(url: string): string {
    return this.sendCommand("addVideo", { url });
  }

  removeVideo(videoId: string): string {
    return this.sendCommand("removeVideo", {
      video_id: videoId
    });
  }

  changeQueue(videoIds: string[]): string {
    return this.sendCommand("changeQueue", {
      video_ids: videoIds
    });
  }

  setSettings(payload: SettingsPayload): string {
    return this.sendCommand("setSettings", payload);
  }

  sendMessage(text: string, commandId?: string): string {
    // Chat keeps its own pending command and waits for initialMessageSeq.
    const id = commandId ?? newCommandId();
    this.sendClientMessage({ type: "sendMessage", token: this.session.token, commandId: id, payload: { text } });
    return id;
  }

  leaveRoom(): string {
    return this.sendCommand("leaveRoom", {});
  }

  getState(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const requestId = newCommandId();
    if (!this.stateRequest.start(requestId, performance.now())) return;
    try {
      this.sendClientMessage({
        type: "getState", token: this.session.token,
        roomId: this.session.roomId, requestId, payload: {}
      });
    } catch {
      this.stateRequest.clear();
    }
  }

  private clearStatePolling(): void {
    if (this.stateTimer !== null) window.clearInterval(this.stateTimer);
    this.stateTimer = null;
    this.stateRequest.clear();
  }

  getChatSeq(): void {
    this.sendRead("getChatSeq");
  }

  getChatMessages(afterSeq: number): void {
    this.sendClientMessage({
      type: "getChatMessages",
      token: this.session.token,
      payload: { afterSeq }
    });
  }

  setPlayback(isPlaying: boolean): string {
    return this.sendCommand("setPlayback", { is_playing: isPlaying });
  }

  private sendCommand(type: string, payload: object): string {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open");
    const commandId = newCommandId();
    const wire = JSON.stringify({ type, token: this.session.token, commandId, payload });
    if (!this.awaitingReplay) socket.send(wire);
    this.pendingCommands.set(commandId, { wire, sentAt: this.awaitingReplay ? null : performance.now() });
    this.scheduleCommandRetry();
    return commandId;
  }

  private clearCommandTimer(): void {
    if (this.commandTimer !== null) window.clearTimeout(this.commandTimer);
    this.commandTimer = null;
  }

  private scheduleCommandRetry(): void {
    this.clearCommandTimer();
    if (this.awaitingReplay || this.socket?.readyState !== WebSocket.OPEN) return;
    // Entries are originally sent in insertion order, but some may have just retried.
    let deadline = Infinity;
    for (const { sentAt } of this.pendingCommands.values()) {
      if (sentAt !== null) deadline = Math.min(deadline, sentAt + COMMAND_ACK_TIMEOUT_MS);
    }
    if (deadline === Infinity) return;
    this.commandTimer = window.setTimeout(() => this.retryCommands(false), Math.max(0, deadline - performance.now()));
  }

  private retryCommands(afterReconnect: boolean): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || this.awaitingReplay) return;
    const now = performance.now();
    try {
      for (const command of this.pendingCommands.values()) {
        if (afterReconnect || command.sentAt === null || now - command.sentAt >= COMMAND_ACK_TIMEOUT_MS) {
          socket.send(command.wire);
          command.sentAt = performance.now();
        }
      }
    } catch {
      this.reconnect();
    }
    this.scheduleCommandRetry();
  }

  private sendRead(type: string): void {
    this.sendClientMessage({
      type,
      token: this.session.token,
      payload: {}
    });
  }

  private sendClientMessage(message: Record<string, unknown>): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }

    this.socket.send(JSON.stringify(message));
  }

  private handleMessage(rawMessage: unknown): void {
    let message: ServerMessage;

    try {
      message = JSON.parse(String(rawMessage)) as ServerMessage;
    } catch {
      this.callbacks.onError?.({
        code: "INVALID_SERVER_MESSAGE",
        message: "Gateway вернул некорректный JSON"
      });
      return;
    }

    switch (message.type) {
      case "pig":
        this.handlePig(message.pigId);
        return;

      case "sendState": {
        const sampledAt = message.requestId === undefined
          ? undefined
          : this.stateRequest.accept(message.requestId, performance.now());
        if (sampledAt !== null) {
          this.handleSendState(message.state, message.initialMessageSeq, sampledAt);
        }
        return;
      }

      case "sendMessage":
        this.handleSendMessage(message.message);
        return;

      case "chatMessages":
        this.handleChatMessages(message);
        return;

      case "commandConfirm":
        this.handleCommandConfirm(message);
        return;

      default:
        this.callbacks.onError?.({
          code: "UNKNOWN_SERVER_MESSAGE",
          message: "Gateway вернул неизвестный тип сообщения"
        });
    }
  }

  private handlePig(pigId: string): void {
    this.clearPigWatchdog();

    if (typeof pigId === "string") {
      try {
        this.sendClientMessage({ type: "pong", pigId });
      } catch {
        this.socket?.close();
        return;
      }
    }

    this.resetPigWatchdog();
  }

  private handleSendState(
    payload: Parameters<typeof normalizeRoomState>[0],
    initialMessageSeq?: number,
    sampledAt?: number
  ): void {
    try {
      this.callbacks.onRoomState?.(
        normalizeRoomState(payload, this.session.roomId),
        initialMessageSeq,
        sampledAt
      );
      if (sampledAt !== undefined && this.awaitingReplay && this.socket?.readyState === WebSocket.OPEN) {
        this.awaitingReplay = false;
        this.retryCommands(true);
      }
    } catch (error) {
      this.callbacks.onError?.({
        code: "INVALID_ROOM_STATE",
        message:
          error instanceof Error
            ? error.message
            : "Некорректное состояние комнаты"
      });
    }
  }

  private handleSendMessage(
    payload: Parameters<typeof normalizeChatMessage>[0]
  ): void {
    try {
      this.callbacks.onChatMessage?.(normalizeChatMessage(payload));
    } catch (error) {
      this.callbacks.onError?.({
        code: "INVALID_CHAT_MESSAGE",
        message:
          error instanceof Error
            ? error.message
            : "Некорректное сообщение чата"
      });
    }
  }

  private handleChatMessages(
    payload: Parameters<typeof normalizeChatMessagesEvent>[0]
  ): void {
    try {
      this.callbacks.onChatMessages?.(normalizeChatMessagesEvent(payload));
    } catch (error) {
      this.callbacks.onError?.({
        code: "INVALID_CHAT_PAGE",
        message:
          error instanceof Error
            ? error.message
            : "Некорректная страница сообщений"
      });
    }
  }

  private handleCommandConfirm(confirm: CommandConfirmMessage): void {
    // These failures don't tell us whether the upstream applied the command.
    const retryable = confirm.error && ["service_unavailable", "gateway_timeout"].includes(confirm.error.code);
    if (confirm.commandId && !retryable && this.pendingCommands.delete(confirm.commandId)) {
      this.scheduleCommandRetry();
    }
    this.callbacks.onCommandConfirm?.(confirm);
  }

  private resetPigWatchdog(): void {
    this.clearPigWatchdog();

    this.pigTimeoutTimer = window.setTimeout(() => {
      this.callbacks.onError?.({
        code: "HEARTBEAT_TIMEOUT",
        message: "Gateway не прислал pig вовремя"
      });

      this.socket?.close(4000, "Heartbeat timeout");
    }, this.heartbeatTimeoutMs);
  }

  private clearPigWatchdog(): void {
    if (this.pigTimeoutTimer !== null) {
      window.clearTimeout(this.pigTimeoutTimer);
      this.pigTimeoutTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();

    const exponentialDelay =
      MIN_RECONNECT_DELAY_MS * 2 ** this.reconnectAttempt;

    const delay = Math.min(
      exponentialDelay,
      MAX_RECONNECT_DELAY_MS
    );

    this.reconnectAttempt += 1;
    this.setStatus("reconnecting");

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(status: ConnectionStatus): void {
    this.callbacks.onStatusChange?.(status);
  }
}
