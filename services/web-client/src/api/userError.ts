const messages: Record<string, string> = {
  network_error: "Не удалось подключиться. Проверьте интернет и попробуйте ещё раз.",
  websocket_error: "Связь с комнатой прервалась. Пытаемся подключиться снова.",
  heartbeat_timeout: "Комната перестала отвечать. Пытаемся подключиться снова.",
  gateway_timeout: "Сервис долго не отвечает. Попробуйте чуть позже.",
  service_unavailable: "Сервис временно недоступен. Попробуйте чуть позже.",
  bad_gateway: "Сервис временно недоступен. Попробуйте чуть позже.",
  censorship_unavailable: "Не удалось проверить сообщение. Попробуйте отправить его чуть позже.",
  command_not_sent: "Не удалось выполнить действие. Проверьте подключение к комнате и попробуйте снова.",
  state_sync_failed: "Не удалось обновить состояние комнаты. Проверьте подключение.",
  room_not_found: "Комната не найдена. Проверьте ссылку или код приглашения.",
  invalid_invite_code: "Проверьте код приглашения или попросите новую ссылку.",
  room_closed: "Эта комната уже закрыта.",
  unauthorized: "Не удалось восстановить вход в комнату. Войдите заново по приглашению.",
  forbidden: "У вас нет доступа к этой комнате. Проверьте приглашение.",
  wrong_room: "Это приглашение ведёт в другую комнату. Войдите по нужной ссылке.",
  session_invalid: "Не удалось восстановить вход в комнату. Войдите заново по приглашению.",
  invalid_token: "Не удалось восстановить вход в комнату. Войдите заново по приглашению.",
  participant_disconnected: "Подключение к комнате ещё не восстановилось. Попробуйте снова после подключения.",
  host_only_mode: "Сейчас управлять видео может только ведущий.",
  host_only_command: "Это действие доступно только ведущему.",
  no_current_video: "Сейчас ничего не играет. Сначала выберите видео.",
  invalid_video_url: "Проверьте ссылку: нужна ссылка на видео Rutube.",
  invalid_payload: "Не удалось выполнить действие. Проверьте введённые данные и попробуйте ещё раз.",
  payload_too_large: "Слишком много текста. Сократите его и попробуйте ещё раз.",
  invalid_chat_message: "Не удалось загрузить сообщение чата.",
  invalid_chat_page: "Не удалось обновить чат. Попробуем загрузить сообщения снова."
};

export function userErrorMessage(code: string, status?: number): string {
  const key = code.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(messages, key)) return messages[key];
  if (status === 401) return messages.unauthorized;
  if (status === 403) return messages.forbidden;
  if (status === 404) return messages.room_not_found;
  if (status === 504) return messages.gateway_timeout;
  if (status === 0) return messages.network_error;
  if (status !== undefined && status >= 500) return messages.service_unavailable;
  return "Что-то пошло не так. Попробуйте ещё раз.";
}
