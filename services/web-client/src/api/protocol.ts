export type ControlMode = "host_only" | "all";
export type ParticipantRole = "host" | "member";

/** Сетевые модели из openapi.yaml (snake_case). */
export interface ContractParticipant {
  id?: string;
  display_name: string;
  role: ParticipantRole | string;
  connected: boolean;
}

export interface ContractPlayback {
  video_id: string | null;
  position_seconds: number;
  is_playing: boolean;
}

export interface ContractQueueItem {
  id: string;
  url: string;
  position: number;
}

export interface ContractRoomState {
  status: string;
  control_mode: ControlMode | string;
  censorship_enabled?: boolean;
  state_version: number;
  current_video_id: string | null;
  playback: ContractPlayback;
  queue: ContractQueueItem[];
  participants: ContractParticipant[];
}

export interface ContractRoomResponse {
  room_id: string;
  invite_code: string;
  invite_link: string;
  token: string;
  participant: ContractParticipant;
  state: ContractRoomState;
}

export interface ContractChatMessage {
  message_id: string;
  messageSeq: number;
  participant_id?: string;
  text: string;
  created_at?: string;
  // Контракт требует display_name. Остальные поля — совместимость со старыми
  // бэкендами, чтобы в чате не показывался голый UUID.
  display_name?: string;
  participant_name?: string;
  author_name?: string;
  displayName?: string;
}

export interface ContractError {
  code: string;
  message: string;
}

export interface CommandConfirmMessage {
  type: "commandConfirm";
  commandId?: string;
  duplicate?: boolean;
  state?: ContractRoomState;
  message?: ContractChatMessage;
  messageSeq?: number;
  left?: boolean;
  error?: ContractError;
}

export interface SendStateMessage {
  type: "sendState";
  requestId?: string;
  initialMessageSeq?: number;
  state: ContractRoomState;
}

export interface SendChatMessage {
  type: "sendMessage";
  message: ContractChatMessage;
}

export interface ChatMessagesEvent {
  type: "chatMessages";
  afterSeq: number;
  messages: ChatMessage[];
  messageSeq: number;
  hasMore: boolean;
}

export interface ContractChatMessagesEvent {
  type: "chatMessages";
  afterSeq: number;
  messages: ContractChatMessage[];
  messageSeq: number;
  hasMore: boolean;
}

export interface PigMessage {
  type: "pig";
  pigId: string;
}

export type ServerMessage =
  | CommandConfirmMessage
  | SendStateMessage
  | SendChatMessage
  | ContractChatMessagesEvent
  | PigMessage;

export interface SettingsPayload {
  mode?: ControlMode;
  censorship_enabled?: boolean;
}

/** Внутренние модели клиента. */
export interface QueueItem {
  id: string;
  url: string;
  position: number;
}

export interface Participant {
  id?: string;
  displayName: string;
  role: ParticipantRole | string;
  connected: boolean;
}

export interface Playback {
  videoId: string | null;
  positionSeconds: number;
  isPlaying: boolean;
}

export interface RoomState {
  roomId: string;
  status: string;
  controlMode: ControlMode | string;
  censorshipEnabled: boolean;
  stateVersion: number;
  currentVideoId: string | null;
  playback: Playback;
  queue: QueueItem[];
  participants: Participant[];
}

export interface Session {
  token: string;
  roomId: string;
  displayName: string;
  roomNameOwner?: string;
  participantId?: string;
  role: ParticipantRole | string;
  // Нужны, чтобы после F5 отличить ту же комнату от приглашения в другую.
  inviteCode?: string;
  inviteLink?: string;
}

export interface ChatMessage {
  messageId: string;
  messageSeq: number;
  participantId: string;
  displayName?: string;
  text: string;
  createdAt: string;
}

export interface GatewayError {
  code: string;
  message: string;
}

export interface RoomBootstrap {
  session: Session;
  state: RoomState;
  inviteCode: string;
  inviteLink: string;

  // Локальный режим для просмотра интерфейса без Gateway.
  demo?: boolean;
}

export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

export function normalizeRoomState(
  state: ContractRoomState,
  roomId: string
): RoomState {
  if (!Number.isInteger(state.state_version)) {
    throw new Error("Gateway returned state without a valid version");
  }

  const playback = state.playback ?? {
    video_id: null,
    position_seconds: 0,
    is_playing: false
  };

  return {
    roomId,
    status: state.status ?? "active",
    controlMode: state.control_mode ?? "host_only",
    censorshipEnabled: state.censorship_enabled === true,
    stateVersion: state.state_version,
    currentVideoId: state.current_video_id ?? null,
    playback: {
      videoId: playback.video_id ?? null,
      positionSeconds:
        typeof playback.position_seconds === "number"
          ? playback.position_seconds
          : 0,
      isPlaying: playback.is_playing === true
    },
    queue: Array.isArray(state.queue)
      ? state.queue.map((item, index) => ({
          id: item.id,
          url: item.url,
          position:
            typeof item.position === "number" ? item.position : index
        }))
      : [],
    participants: Array.isArray(state.participants)
      ? state.participants.map((participant) => ({
          id:
            typeof participant.id === "string" && participant.id
              ? participant.id
              : undefined,
          displayName: participant.display_name,
          role: participant.role,
          connected: participant.connected === true
        }))
      : []
  };
}

export function normalizeChatMessage(
  message: ContractChatMessage
): ChatMessage {
  if (
    !message ||
    typeof message.message_id !== "string" ||
    !Number.isInteger(message.messageSeq) ||
    typeof message.text !== "string"
  ) {
    throw new Error("Gateway returned an invalid chat message");
  }

  const displayName = [
    message.display_name,
    message.participant_name,
    message.author_name,
    message.displayName
  ].find(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0
  )?.trim();

  return {
    messageId: message.message_id,
    messageSeq: message.messageSeq,
    participantId: message.participant_id ?? "",
    displayName,
    text: message.text,
    createdAt: message.created_at ?? ""
  };
}

export function normalizeChatMessagesEvent(
  event: ContractChatMessagesEvent
): ChatMessagesEvent {
  if (
    !event ||
    !Number.isInteger(event.afterSeq) ||
    !Number.isInteger(event.messageSeq) ||
    !Array.isArray(event.messages)
  ) {
    throw new Error("Gateway returned an invalid chat page");
  }

  return {
    type: "chatMessages",
    afterSeq: event.afterSeq,
    messages: event.messages.map(normalizeChatMessage),
    messageSeq: event.messageSeq,
    hasMore: event.hasMore === true
  };
}

export function normalizeBootstrap(
  response: ContractRoomResponse
): RoomBootstrap {
  if (
    typeof response.room_id !== "string" ||
    typeof response.token !== "string"
  ) {
    throw new Error("Gateway returned an invalid room response");
  }

  const inviteCode = response.invite_code ?? "";
  const inviteLink = response.invite_link ?? "";

  return {
    session: {
      token: response.token,
      roomId: response.room_id,
      displayName: response.participant?.display_name ?? "",
      participantId:
        typeof response.participant?.id === "string" &&
        response.participant.id
          ? response.participant.id
          : undefined,
      role: response.participant?.role ?? "member",
      inviteCode,
      inviteLink
    },
    state: normalizeRoomState(response.state, response.room_id),
    inviteCode,
    inviteLink
  };
}
