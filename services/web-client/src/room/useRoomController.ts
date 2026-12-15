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

function shouldRetryPendingCommands(): boolean {
  return (
    import.meta.env.VITE_RETRY_PENDING_COMMANDS?.toLowerCase() === "true"
  );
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
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>(demo ? "connected" : "idle");
  const [messages, setMessages] = useState<ChatMessage[]>([
    ...demoMessages
  ]);
  const [chatGap, setChatGap] = useState<number | null>(null);
  const [lastError, setLastError] =
    useState<GatewayError | null>(null);
  const [pendingChat, setPendingChat] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const socketRef = useRef<RoomSocket | null>(null);
  const stateRef = useRef(bootstrap.state);
  const messagesRef = useRef<ChatMessage[]>([...demoMessages]);
  const bufferRef = useRef<Map<number, ChatMessage>>(new Map());
  const expectedSeqRef = useRef<number | null>(
    demo
      ? Math.max(...demoMessages.map((message) => message.messageSeq), 0) + 1
      : null
  );
  const chatReadyRef = useRef(demo);
  const chatRequestInFlightRef = useRef(false);
  const lastChatRecoveryAtRef = useRef(0);
  const pendingChatCommandRef = useRef<string | null>(null);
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
  }, []);

  const publishMessages = useCallback(() => {
    setMessages([...messagesRef.current]);
  }, []);

  const updateChatGap = useCallback(() => {
    const expected = expectedSeqRef.current;
    if (expected === null || !chatReadyRef.current) {
      setChatGap(null);
      return;
    }
    if (bufferRef.current.size === 0) {
      setChatGap(null);
      return;
    }
    // Есть буферизованные сообщения — значит пропуск перед ними.
    setChatGap(expected);
  }, []);

  const drainBuffer = useCallback(() => {
    const expected = expectedSeqRef.current;
    if (expected === null) return;

    let next = expected;
    let changed = false;

    while (bufferRef.current.has(next)) {
      const message = bufferRef.current.get(next)!;
      bufferRef.current.delete(next);
      messagesRef.current.push(message);
      next += 1;
      changed = true;
    }

    if (changed) {
      expectedSeqRef.current = next;
      publishMessages();
    }

    updateChatGap();
  }, [publishMessages, updateChatGap]);

  const acceptMessage = useCallback(
    (message: ChatMessage) => {
      const expected = expectedSeqRef.current;
      if (expected === null) {
        // До initialMessageSeq буферизуем только если уже готовы? Нет —
        // по контракту до установки границы не принимаем "новые".
        // Сохраним в буфер, drain произойдёт после установки границы.
        bufferRef.current.set(message.messageSeq, message);
        return;
      }

      // Старые/уже показанные — игнор.
      if (message.messageSeq < expected) {
        return;
      }
      if (bufferRef.current.has(message.messageSeq)) {
        return;
      }
      if (
        messagesRef.current.some(
          (item) =>
            item.messageId === message.messageId ||
            item.messageSeq === message.messageSeq
        )
      ) {
        return;
      }

      bufferRef.current.set(message.messageSeq, message);
      drainBuffer();
    },
    [drainBuffer]
  );

  const resetChat = useCallback(
    (initialMessageSeq: number | null) => {
      // Новый сокет / новая граница: старый буфер невалиден.
      messagesRef.current = [];
      bufferRef.current.clear();
      chatRequestInFlightRef.current = false;
      lastChatRecoveryAtRef.current = 0;
      if (initialMessageSeq === null || !Number.isInteger(initialMessageSeq)) {
        chatReadyRef.current = false;
        expectedSeqRef.current = null;
      } else {
        chatReadyRef.current = true;
        expectedSeqRef.current = initialMessageSeq + 1;
      }
      publishMessages();
      updateChatGap();
    },
    [publishMessages, updateChatGap]
  );

  const requestChatGapFill = useCallback((force = false) => {
    if (demo) return;
    const socket = socketRef.current;
    const expected = expectedSeqRef.current;
    if (!socket || expected === null || !chatReadyRef.current) return;
    if (chatRequestInFlightRef.current) return;

    // afterSeq = последний непрерывно показанный номер.
    const afterSeq = Math.max(0, expected - 1);
    const now = Date.now();
    if (!force && now - lastChatRecoveryAtRef.current < 1500) return;

    // Запрашиваем либо когда есть реальный разрыв (буфер впереди),
    // либо по периодической проверке хвоста.
    const hasGap = bufferRef.current.size > 0;
    const shouldCheckTail = force || hasGap;
    if (!shouldCheckTail) return;

    try {
      chatRequestInFlightRef.current = true;
      lastChatRecoveryAtRef.current = now;
      socket.getChatMessages(afterSeq);
    } catch {
      chatRequestInFlightRef.current = false;
    }
  }, [demo]);

  const handleChatMessages = useCallback(
    (page: ChatMessagesEvent) => {
      chatRequestInFlightRef.current = false;
      // Ответ устаревшего/чужого диапазона игнорируем по afterSeq.
      const expected = expectedSeqRef.current;
      if (expected === null) return;
      const lastContiguous = expected - 1;
      if (page.afterSeq !== lastContiguous) {
        // Если сервер вернул страницу для другого afterSeq, попробуем ещё раз
        // при следующем цикле.
        return;
      }

      for (const message of page.messages) {
        acceptMessage(message);
      }

      // Если есть ещё страницы — дотягиваем.
      if (page.hasMore && bufferRef.current.size > 0) {
        window.setTimeout(() => requestChatGapFill(true), 0);
      } else if (page.hasMore) {
        // hasMore даже без буфера впереди: возможно потеря хвоста.
        window.setTimeout(() => requestChatGapFill(true), 200);
      }
    },
    [acceptMessage, requestChatGapFill]
  );

  const handleChatSeq = useCallback(
    (sequence: number) => {
      if (!Number.isInteger(sequence)) return;
      const expected = expectedSeqRef.current;
      if (expected === null) {
        // getChatSeq без initialMessageSeq от sendState использовать опасно,
        // но если граница ещё не пришла — можно только как подсказку хвоста.
        return;
      }
      // Если сервер сообщает хвост дальше нашего последнего непрерывного номера,
      // а буфера нет — значит потеряли хвост (последнее сообщение).
      if (sequence >= expected && bufferRef.current.size === 0) {
        requestChatGapFill();
      } else if (bufferRef.current.size > 0) {
        requestChatGapFill();
      }
    },
    [requestChatGapFill]
  );

  const applyState = useCallback((incoming: RoomState) => {
    const current = stateRef.current;
    // Одинаковая версия допустима для коррекции позиции (контракт).
    if (incoming.stateVersion < current.stateVersion) {
      return;
    }
    stateRef.current = incoming;
    setState(incoming);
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
      onSessionInvalidRef.current?.(`${error.code}: ${error.message}`);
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
          acceptMessage(normalizeChatMessage(confirm.message));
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
        handleChatSeq(confirm.messageSeq);
      }

      if (confirm.left === true) {
        leavingCommandRef.current = null;
        setLeaving(false);
        onLeftRef.current?.();
        return;
      }

      if (
        confirm.commandId &&
        pendingChatCommandRef.current === confirm.commandId
      ) {
        pendingChatCommandRef.current = null;
        setPendingChat(false);
      }

      if (
        confirm.commandId &&
        leavingCommandRef.current === confirm.commandId
      ) {
        leavingCommandRef.current = null;
        setLeaving(false);
      }
    },
    [
      acceptMessage,
      applyState,
      bootstrap.session.roomId,
      handleChatSeq,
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
      retryPendingCommands: shouldRetryPendingCommands(),
      heartbeatTimeoutMs: parseNumberEnv(
        import.meta.env.VITE_HEARTBEAT_TIMEOUT_MS,
        20_000
      ),
      callbacks: {
        onStatusChange: setConnectionStatus,
        onConnected: () => {
          // После реконнекта нужен новый initialMessageSeq через getState/sendState.
          // Буфер сбросится, когда придёт sendState с initialMessageSeq.
          socket.getState();
        },
        onRoomState: (incoming, initialMessageSeq) => {
          applyState(incoming);
          if (initialMessageSeq !== undefined) {
            resetChat(initialMessageSeq);
          }
        },
        onChatMessage: acceptMessage,
        onChatMessages: handleChatMessages,
        onCommandConfirm: handleCommandConfirm,
        onError: (error) => {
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
    resetChat
  ]);

  useEffect(() => {
    if (demo) return;

    const intervalMs = parseNumberEnv(
      import.meta.env.VITE_STATE_SYNC_INTERVAL_MS,
      10_000
    );

    const interval = window.setInterval(() => {
      synchronizeState();
      // Периодическая проверка хвоста чата даже без последующего сообщения.
      requestChatGapFill();
    }, intervalMs);

    return () => {
      window.clearInterval(interval);
    };
  }, [demo, requestChatGapFill, synchronizeState]);

  // Если есть разрыв, пробуем дозапросить.
  useEffect(() => {
    if (demo) return;
    if (chatGap !== null) {
      requestChatGapFill();
    }
  }, [chatGap, demo, requestChatGapFill]);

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
  const role = selfParticipant?.role ?? bootstrap.session.role;

  const canControl =
    connectionStatus === "connected" &&
    state.status === "active" &&
    (role === "host" || state.controlMode === "all");

  const canSetSettings =
    connectionStatus === "connected" &&
    state.status === "active" &&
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
    messages,
    chatGap,
    connectionStatus,
    lastError,
    pendingChat,
    leaving,
    role,
    canControl,
    canSetSettings,
    participantId: bootstrap.session.participantId,
    clearError: () => setLastError(null),
    synchronizeState,

    playpause: () =>
      run(
        () => {
          const current = stateRef.current;
          bumpState({
            playback: {
              ...current.playback,
              isPlaying: !current.playback.isPlaying
            }
          });
        },
        (socket) => {
          // Контракт: playpause атомарно переключает.
          socket.playpause();
        }
      ),

    setPlayback: (isPlaying: boolean) =>
      run(
        () => {
          const current = stateRef.current;
          bumpState({
            playback: { ...current.playback, isPlaying }
          });
        },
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
          const nextCurrent = currentRemoved
            ? queue[0]?.id ?? null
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
          const nextSeq = expectedSeqRef.current ?? 1;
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
          if (pendingChatCommandRef.current) {
            throw new Error("Предыдущее сообщение ещё не подтверждено");
          }
          const commandId = socket.sendMessage(text);
          pendingChatCommandRef.current = commandId;
          setPendingChat(true);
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
