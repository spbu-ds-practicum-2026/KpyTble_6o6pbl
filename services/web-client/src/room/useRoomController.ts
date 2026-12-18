import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ChatMessage,
  type ChatMessagesEvent,
  type CommandConfirmMessage,
  type ConnectionStatus,
  type GatewayError,
  type QueueItem,
  type RoomBootstrap,
  type RoomState,
  type SettingsPayload,
  normalizeChatMessage,
  normalizeRoomState
} from "../api/protocol";
import { RoomSocket } from "../realtime/RoomSocket";
import { userErrorMessage } from "../api/userError";
import { positionAt, selectRoomState } from "../realtime/stateSync";
import { ChatSync, CHAT_TAIL_INTERVAL_MS } from "./chatSync";
import { DEMO_MESSAGES } from "./demoBootstrap";

interface UseRoomControllerOptions {
  onLeft?: () => void;
  onSessionInvalid?: (message: string) => void;
}

function parseNumberEnv(
  value: string | undefined,
  fallback: number
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toGatewayError(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string
): GatewayError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const e = error as { code?: unknown; message?: unknown };
    if (typeof e.code === "string" && typeof e.message === "string") {
      return { code: e.code, message: e.message };
    }
  }
  if (error instanceof Error) {
    return {
      code: fallbackCode,
      message: error.message || fallbackMessage
    };
  }
  return { code: fallbackCode, message: fallbackMessage };
}

function isSessionInvalid(error: GatewayError | null | undefined): boolean {
  if (!error) return false;
  const code = error.code.toLowerCase();
  const message = error.message.toLowerCase();
  return (
    code === "unauthorized" ||
    code === "forbidden" ||
    code === "wrong_room" ||
    code === "room_not_found" ||
    code === "room_closed" ||
    code === "session_invalid" ||
    code === "invalid_token" ||
    message.includes("token") && (message.includes("invalid") || message.includes("expired") || message.includes("unauthorized")) ||
    message.includes("room closed") ||
    message.includes("комнат") && message.includes("закры")
  );
}

export function useRoomController(
  bootstrap: RoomBootstrap,
  options: UseRoomControllerOptions = {}
) {
  const demo = bootstrap.demo === true;
  const demoMessages = demo ? DEMO_MESSAGES : [];

  const [state, setState] = useState<RoomState>(bootstrap.state);
  const [playbackSample, setPlaybackSample] = useState(() => ({
    playback: bootstrap.state.playback, sampledAt: performance.now()
  }));
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>(demo ? "connected" : "idle");
  const [messages, setMessages] = useState<ChatMessage[]>([
    ...demoMessages
  ]);
  const [chatGap, setChatGap] = useState<number | null>(null);
  const [lastError, setLastError] =
    useState<GatewayError | null>(null);
  const [pendingChat, setPendingChat] = useState(false);
  const [chatReady, setChatReady] = useState(demo);
  const [leaving, setLeaving] = useState(false);

  const socketRef = useRef<RoomSocket | null>(null);
  const stateRef = useRef(bootstrap.state);
  const sampledAtRef = useRef(playbackSample.sampledAt);
  const [chat] = useState(() => {
    const sync = new ChatSync();
    if (demo) {
      sync.reset(0);
      demoMessages.forEach((message) => sync.receive(message));
    }
    return sync;
  });
  const leavingCommandRef = useRef<string | null>(null);
  const onLeftRef = useRef(options.onLeft);
  const onSessionInvalidRef = useRef(options.onSessionInvalid);

  onLeftRef.current = options.onLeft;
  onSessionInvalidRef.current = options.onSessionInvalid;

  const bumpState = useCallback((patch: Partial<RoomState>): void => {
    const current = stateRef.current;
    const next: RoomState = {
      ...current,
      ...patch,
      stateVersion: current.stateVersion + 1
    };
    stateRef.current = next;
    setState(next);
    if (patch.playback) {
      sampledAtRef.current = performance.now();
      setPlaybackSample({ playback: patch.playback, sampledAt: sampledAtRef.current });
    }
  }, []);

  const setDemoPlayback = (isPlaying: boolean) => {
    const playback = stateRef.current.playback;
    const positionSeconds = positionAt(playback.positionSeconds, playback.isPlaying,
      sampledAtRef.current, performance.now());
    bumpState({ playback: { ...playback, positionSeconds, isPlaying } });
  };

  const publishChat = useCallback(() => {
    setMessages([...chat.messages]);
    setChatGap(chat.gap);
    setPendingChat(chat.pending !== null);
    setChatReady(chat.initialSeq !== null);
  }, [chat]);

  const requestChat = useCallback(() => {
    const socket = socketRef.current;
    if (!socket || demo) return;
    try {
      chat.request((afterSeq) => socket.getChatMessages(afterSeq));
    } catch {
      // The next tail check or connection can retry.
    }
  }, [chat, demo]);

  const acceptMessage = useCallback((message: ChatMessage) => {
    chat.receive(message);
    publishChat();
    if (chat.gap !== null) requestChat();
  }, [chat, publishChat, requestChat]);

  const handleChatMessages = useCallback((page: ChatMessagesEvent) => {
    const more = chat.receivePage(page);
    publishChat();
    if (more) requestChat();
  }, [chat, publishChat, requestChat]);

  const applyState = useCallback((incoming: RoomState, sampledAt?: number) => {
    const next = selectRoomState(stateRef.current, incoming, sampledAt !== undefined);
    if (!next) return;
    stateRef.current = next;
    setState(next);
    sampledAtRef.current = sampledAt ?? performance.now();
    setPlaybackSample({ playback: next.playback, sampledAt: sampledAtRef.current });
  }, []);

  const reportError = useCallback((error: GatewayError) => {
    setLastError(error);
    if (isSessionInvalid(error)) {
      // Недействительная сессия/закрытая комната: прекращаем реконнект.
      try {
        socketRef.current?.close();
      } catch {
        // ignore
      }
      socketRef.current = null;
      const code = error.code.toLowerCase();
      const reason = ["room_closed", "room_not_found", "wrong_room", "forbidden"].includes(code)
        ? code
        : /room closed|комнат.*закры/i.test(error.message) ? "room_closed" : "session_invalid";
      onSessionInvalidRef.current?.(userErrorMessage(reason));
    }
  }, []);

  const handleCommandConfirm = useCallback(
    (confirm: CommandConfirmMessage) => {
      if (confirm.error) {
        const err = {
          code: confirm.error.code,
          message: confirm.error.message
        };
        reportError(err);
      }

      if (confirm.state) {
        try {
          applyState(
            normalizeRoomState(confirm.state, bootstrap.session.roomId)
          );
        } catch (error) {
          reportError(
            toGatewayError(
              error,
              "INVALID_ROOM_STATE",
              "Некорректное состояние комнаты"
            )
          );
        }
      }

      if (confirm.message) {
        try {
          const message = normalizeChatMessage(confirm.message);
          chat.confirm(confirm.commandId, message.messageSeq);
          acceptMessage(message);
        } catch (error) {
          reportError(
            toGatewayError(
              error,
              "INVALID_CHAT_MESSAGE",
              "Некорректное сообщение чата"
            )
          );
        }
      }

      if (typeof confirm.messageSeq === "number") {
        chat.confirm(confirm.commandId, confirm.messageSeq);
        publishChat();
        if (chat.afterSeq !== null && confirm.messageSeq > chat.afterSeq) requestChat();
      }

      if (confirm.left === true) {
        leavingCommandRef.current = null;
        setLeaving(false);
        onLeftRef.current?.();
        return;
      }

      if (confirm.error && chat.pending?.id === confirm.commandId && chat.pending) {
        if (["service_unavailable", "gateway_timeout"].includes(confirm.error.code)) {
          // Reconnect before retrying an operation whose outcome is unknown.
          socketRef.current?.reconnect();
        } else {
          chat.pending = null;
          publishChat();
        }
      }
      if (confirm.error && !confirm.commandId) chat.requestAfter = null;

      if (
        confirm.commandId &&
        leavingCommandRef.current === confirm.commandId &&
        !["service_unavailable", "gateway_timeout"].includes(confirm.error?.code ?? "")
      ) {
        leavingCommandRef.current = null;
        setLeaving(false);
      }
    },
    [
      acceptMessage,
      applyState,
      bootstrap.session.roomId,
      chat,
      publishChat,
      requestChat,
      reportError
    ]
  );

  const requireSocket = useCallback((): RoomSocket => {
    const socket = socketRef.current;
    if (!socket) {
      throw new Error("WebSocket ещё не создан");
    }
    return socket;
  }, []);

  const synchronizeState = useCallback((): void => {
    if (demo) return;
    try {
      requireSocket().getState();
    } catch (error) {
      reportError(
        toGatewayError(
          error,
          "STATE_SYNC_FAILED",
          "Не удалось запросить состояние комнаты"
        )
      );
    }
  }, [demo, reportError, requireSocket]);

  useEffect(() => {
    if (demo) {
      setConnectionStatus("connected");
      return;
    }

    const socket = new RoomSocket({
      session: bootstrap.session,
      heartbeatTimeoutMs: parseNumberEnv(
        import.meta.env.VITE_HEARTBEAT_TIMEOUT_MS,
        20_000
      ),
      callbacks: {
        onStatusChange: (status) => {
          setConnectionStatus(status);
          if (status !== "connected") {
            chat.reset(null);
            publishChat();
          }
        },
        onRoomState: (incoming, initialMessageSeq, sampledAt) => {
          applyState(incoming, sampledAt);
          if (incoming.status === "closed" && stateRef.current.status === "closed") {
            reportError({ code: "room_closed", message: "Комната закрыта" });
            return;
          }
          if (chat.initialSeq === null && initialMessageSeq !== undefined &&
              Number.isInteger(initialMessageSeq) && initialMessageSeq >= 0) {
            chat.reset(initialMessageSeq);
            publishChat();
            try {
              chat.retrySend((text, id) => socket.sendMessage(text, id));
            } catch {
              socket.reconnect();
            }
          }
        },
        onChatMessage: acceptMessage,
        onChatMessages: handleChatMessages,
        onCommandConfirm: handleCommandConfirm,
        onError: (error) => {
          if (error.code === "INVALID_CHAT_PAGE") chat.requestAfter = null;
          reportError(error);
        }
      }
    });

    socketRef.current = socket;
    socket.connect();

    return () => {
      socket.close();
      socketRef.current = null;
    };
  }, [
    acceptMessage,
    applyState,
    bootstrap.session,
    demo,
    handleChatMessages,
    handleCommandConfirm,
    reportError,
    chat,
    publishChat
  ]);

  useEffect(() => {
    if (demo) return;
    const interval = window.setInterval(requestChat, CHAT_TAIL_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [demo, requestChat]);

  const selfParticipant = useMemo(() => {
    const byId =
      bootstrap.session.participantId !== undefined
        ? state.participants.find(
            (p) => p.id === bootstrap.session.participantId
          )
        : undefined;
    return byId ?? null;
  }, [bootstrap.session.participantId, state.participants]);

  // Роль берём из актуального state по participant.id (не из входа).
  const role = selfParticipant?.role ?? "member";

  const canControl =
    connectionStatus === "connected" &&
    state.status === "active" &&
    selfParticipant?.connected === true &&
    (role === "host" || state.controlMode === "all");

  const canSetSettings =
    connectionStatus === "connected" &&
    state.status === "active" &&
    selfParticipant?.connected === true &&
    role === "host";

  const run = useCallback(
    (
      localAction: () => void,
      socketCommand?: (socket: RoomSocket) => void
    ): boolean => {
      try {
        setLastError(null);
        if (demo) {
          localAction();
          return true;
        }
        if (!socketCommand) {
          throw new Error("Действие недоступно без Gateway");
        }
        socketCommand(requireSocket());
        return true;
      } catch (error) {
        reportError(
          toGatewayError(
            error,
            "COMMAND_NOT_SENT",
            "Команда не была отправлена"
          )
        );
        return false;
      }
    },
    [demo, reportError, requireSocket]
  );

  return {
    state,
    playbackSample,
    messages,
    chatGap,
    connectionStatus,
    lastError,
    pendingChat,
    chatReady,
    leaving,
    role,
    canControl,
    canSetSettings,
    participantId: bootstrap.session.participantId,
    clearError: () => setLastError(null),
    synchronizeState,

    playpause: () =>
      run(
        () => setDemoPlayback(!stateRef.current.playback.isPlaying),
        (socket) => {
          // Контракт: playpause атомарно переключает.
          socket.playpause();
        }
      ),

    setPlayback: (isPlaying: boolean) =>
      run(
        () => setDemoPlayback(isPlaying),
        (socket) => {
          socket.setPlayback(isPlaying);
        }
      ),

    nextVideo: () =>
      run(
        () => {
          const current = stateRef.current;
          const index = current.queue.findIndex(
            (item) => item.id === current.currentVideoId
          );
          const next = current.queue[index + 1] ?? null;
          bumpState({
            currentVideoId: next?.id ?? null,
            playback: {
              videoId: next?.id ?? null,
              positionSeconds: 0,
              // nextVideo выбирает следующее с позиции 0 на паузе.
              isPlaying: false
            }
          });
        },
        (socket) => {
          socket.nextVideo();
        }
      ),

    seek: (positionSeconds: number) =>
      run(
        () => {
          const current = stateRef.current;
          bumpState({
            playback: {
              ...current.playback,
              positionSeconds
            }
          });
        },
        (socket) => {
          socket.seek(positionSeconds);
        }
      ),

    addVideo: (url: string) =>
      run(
        () => {
          const current = stateRef.current;
          const id = `demo-video-${Date.now()}`;
          const queue = [
            ...current.queue,
            { id, url, position: current.queue.length }
          ];
          const isFirst = current.currentVideoId === null;
          bumpState({
            queue,
            currentVideoId: isFirst ? id : current.currentVideoId,
            playback: isFirst
              ? { videoId: id, positionSeconds: 0, isPlaying: false }
              : current.playback
          });
        },
        (socket) => {
          socket.addVideo(url);
        }
      ),

    removeVideo: (videoId: string) =>
      run(
        () => {
          const current = stateRef.current;
          const queue: QueueItem[] = current.queue
            .filter((item) => item.id !== videoId)
            .map((item, index) => ({ ...item, position: index }));
          const currentRemoved = current.currentVideoId === videoId;
          const oldIndex = current.queue.findIndex((item) => item.id === videoId);
          const nextCurrent = currentRemoved
            ? current.queue[oldIndex + 1]?.id ?? null
            : current.currentVideoId;
          bumpState({
            queue,
            currentVideoId: nextCurrent,
            playback: currentRemoved
              ? {
                  videoId: nextCurrent,
                  positionSeconds: 0,
                  isPlaying: false
                }
              : current.playback
          });
        },
        (socket) => {
          socket.removeVideo(videoId);
        }
      ),

    changeQueue: (videoIds: string[]) =>
      run(
        () => {
          const current = stateRef.current;
          const byId = new Map(current.queue.map((item) => [item.id, item]));
          const queue: QueueItem[] = [];
          for (const id of videoIds) {
            const item = byId.get(id);
            if (item) queue.push({ ...item, position: queue.length });
          }
          bumpState({ queue });
        },
        (socket) => {
          socket.changeQueue(videoIds);
        }
      ),

    setSettings: (payload: SettingsPayload) =>
      run(
        () => {
          const patch: Partial<RoomState> = {};
          if (payload.mode) patch.controlMode = payload.mode;
          if (typeof payload.censorship_enabled === "boolean") {
            patch.censorshipEnabled = payload.censorship_enabled;
          }
          bumpState(patch);
        },
        (socket) => {
          socket.setSettings(payload);
        }
      ),

    sendChatMessage: (text: string) =>
      run(
        () => {
          const nextSeq = (chat.afterSeq ?? 0) + 1;
          acceptMessage({
            messageId: `demo-message-${nextSeq}-${Date.now()}`,
            messageSeq: nextSeq,
            participantId:
              bootstrap.session.participantId ?? bootstrap.session.displayName,
            displayName: bootstrap.session.displayName,
            text,
            createdAt: new Date().toISOString()
          });
        },
        (socket) => {
          chat.startSend(text, (value) => socket.sendMessage(value));
          publishChat();
        }
      ),

    leaveRoom: () =>
      run(
        () => {
          onLeftRef.current?.();
        },
        (socket) => {
          const commandId = socket.leaveRoom();
          leavingCommandRef.current = commandId;
          setLeaving(true);
        }
      )
  };
}
