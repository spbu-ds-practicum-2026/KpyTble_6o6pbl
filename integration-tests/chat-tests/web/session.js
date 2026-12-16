// One outstanding membership per test-site tab, retained across reloads.
// Never discard the token until Gateway has confirmed leaveRoom.
const KEY = "plotina-chat-test-session-v1";
export class SessionLease {
  constructor(storage) { this.storage = storage; }
  current() {
    const raw = this.storage.getItem(KEY);
    if (!raw) return null;
    const lease = JSON.parse(raw);
    if (!lease.session?.token || !lease.gateway || !lease.inviteCode) throw new Error("Повреждена сохранённая тестовая сессия; новый участник не создан");
    return lease;
  }
  async acquire(gateway, inviteCode, displayName, join) {
    const existing = this.current();
    if (existing) {
      if (existing.gateway !== gateway || existing.inviteCode !== inviteCode) {
        throw new Error("Сначала выйдите из предыдущей комнаты кнопкой «Выйти из комнаты». Новый участник не создан.");
      }
      return existing.session;
    }
    // Check that storage is writable BEFORE creating a membership.
    this.storage.setItem(KEY, "null");
    this.storage.removeItem(KEY);
    const session = await join();
    this.storage.setItem(KEY, JSON.stringify({ gateway, inviteCode, displayName, session }));
    return session;
  }
  release() { this.storage.removeItem(KEY); }
}

export async function preflightSocket(url, signal) {
  const parsed = new URL(url);
  if (!["ws:", "wss:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Укажите ws://адрес:порт/ws без токенов, query и паролей");
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const finish = error => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      socket.onopen = socket.onerror = socket.onclose = null;
      socket.close();
      error ? reject(error) : resolve();
    };
    const cancel = () => finish(new DOMException("Остановлено пользователем", "AbortError"));
    const timer = setTimeout(() => finish(new Error("WebSocket не открылся за 5 секунд. Участник не создан.")), 5000);
    socket.onopen = () => finish();
    socket.onerror = () => finish(new Error(`WebSocket недоступен. Разрешите Origin ${location.origin} в Gateway, проверьте адрес /ws. Участник не создан.`));
    socket.onclose = event => finish(new Error(`Проверка WebSocket: close ${event.code}. Участник не создан.`));
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
