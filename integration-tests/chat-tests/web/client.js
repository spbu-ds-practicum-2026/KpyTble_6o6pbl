export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export const id = () => globalThis.crypto?.randomUUID?.() ?? `test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
export async function until(predicate, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Таймаут: ${description}`);
    await delay(25);
  }
}

// Reference client used by the test harness, NOT the application's frontend.
export class TestClient {
  constructor(name, session, openSocket, log, render) {
    Object.assign(this, { name, session, openSocket, log, render });
    this.visible = [];
    this.buffer = new Map();
    this.requests = [];
    this.confirms = new Map();
    this.incoming = [];
    this.connections = 0;
    this.baseline = null;
    this.last = null;
    this.pending = null;
    this.fault = null;
    this.read = null;
    this.poll = null;
    this.socket = null;
    this.closed = false;
    this.error = null;
  }

  note(direction, frame) {
    // Build a new object: tokens are neither logged nor exported.
    const { token, ...safe } = frame;
    this.log(this.name, direction, safe);
  }

  async connect({ forLeave = false } = {}) {
    this.signal?.throwIfAborted();
    this.disconnect();
    this.error = null;
    this.closed = false;
    this.baseline = null;
    this.last = null;
    this.visible = [];
    this.buffer.clear();
    this.read = null;
    this.receivedState = false;
    const socket = this.openSocket(this.session);
    this.socket = socket;
    this.connections++;
    socket.onopen = () => {
      if (socket !== this.socket) return;
      try { this.write({ type: "getState", roomId: this.session.room_id, payload: {} }); }
      catch (error) { this.error = error; }
    };
    socket.onmessage = event => {
      if (socket !== this.socket) return;
      try {
        const frame = JSON.parse(event.data);
        if (frame.type === "pig") {
          socket.send(JSON.stringify({ type: "pong", pigId: frame.pigId }));
          return;
        }
        this.note("← wire", frame);
        this.incoming.push(frame);
        if (this.fault?.(frame)) {
          this.note("× fault", { type: frame.type, messageSeq: frame.message?.messageSeq });
          return;
        }
        this.accept(frame);
      } catch (error) { this.error = error; }
      this.render();
    };
    socket.onerror = () => {
      if (socket !== this.socket) return;
      this.error ??= new Error("Ошибка WebSocket: проверь URL /ws, доступность Gateway и разрешённый Origin страницы");
    };
    socket.onclose = event => {
      if (socket !== this.socket || this.closed) return;
      const detail = { code: event.code ?? "unknown", reason: event.reason || "не указана", wasClean: event.wasClean ?? false };
      this.note("× close", detail);
      this.error ??= new Error(`Gateway закрыл WebSocket: code=${detail.code}, reason=${detail.reason}. ${detail.code === 1006 ? "Браузер не получил close-frame: проверь Origin, адрес /ws, прокси и логи Gateway." : "Смотри предыдущую ошибку протокола в журнале и логи Gateway."}`);
    };
    await this.wait(() => forLeave ? this.receivedState : this.baseline !== null, forLeave ? "sendState для выхода" : "initialMessageSeq");
    this.render();
  }

  async wait(predicate, description, timeout) {
    await until(() => { this.signal?.throwIfAborted(); if (this.error) throw this.error; return predicate(); }, `${this.name}: ${description}`, timeout);
  }

  write(frame) {
    if (frame.type !== "leaveRoom") this.signal?.throwIfAborted();
    if (this.socket?.readyState !== 1) throw new Error("WebSocket не открыт");
    const request = { ...frame, token: this.session.token };
    this.note("→", request);
    this.socket.send(JSON.stringify(request));
  }

  accept(frame) {
    if (frame.type === "sendState") this.receivedState = true;
    if (frame.type === "sendState" && Number.isSafeInteger(frame.initialMessageSeq)) {
      if (this.baseline !== null) return;
      this.baseline = frame.initialMessageSeq;
      this.last = this.baseline;
      this.drain();
    } else if (frame.type === "sendMessage") {
      this.insert(frame.message);
    } else if (frame.type === "chatMessages") {
      if (!this.read || frame.afterSeq !== this.read.afterSeq) throw new Error("Ответ chatMessages не соответствует запросу");
      if (!Array.isArray(frame.messages) || frame.messages.length > 100 || typeof frame.hasMore !== "boolean" ||
          !Number.isSafeInteger(frame.messageSeq)) throw new Error("Некорректная страница chatMessages");
      let previous = frame.afterSeq;
      for (const message of frame.messages) {
        if (message.messageSeq <= previous || message.messageSeq > frame.messageSeq) throw new Error("Неверный порядок/граница страницы");
        previous = message.messageSeq;
      }
      this.read = null;
      for (const message of frame.messages) this.insert(message);
      if (frame.hasMore && !frame.messages.length) throw new Error("hasMore=true при пустой странице");
      if (frame.hasMore) this.recover("pagination");
    } else if (frame.type === "commandConfirm") {
      if (frame.error) {
        const error = new Error(`${frame.error.code}: ${frame.error.message}`);
        error.code = frame.error.code;
        throw error;
      }
      if (frame.commandId) {
        this.confirms.set(frame.commandId, frame);
        if (this.pending?.commandId === frame.commandId) {
          this.pending.confirmed = true;
          this.pending.sequence = frame.message?.messageSeq;
          this.finishPending();
        }
      }
    }
  }

  insert(message) {
    const seq = message?.messageSeq;
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("Некорректный messageSeq");
    if (this.baseline !== null && seq <= this.last) return;
    this.buffer.set(seq, message);
    this.drain();
    if (this.baseline !== null && seq > this.last + 1) this.recover("gap");
  }

  drain() {
    if (this.baseline === null) return;
    for (const seq of this.buffer.keys()) if (seq <= this.last) this.buffer.delete(seq);
    while (this.buffer.has(this.last + 1)) {
      this.last++;
      const message = this.buffer.get(this.last);
      this.buffer.delete(this.last);
      this.visible.push(message);
      this.note("✓ display", message);
    }
    this.finishPending();
  }

  finishPending() {
    if (this.pending?.confirmed && Number.isSafeInteger(this.pending.sequence) &&
        this.baseline !== null && (this.pending.sequence <= this.baseline || this.last >= this.pending.sequence)) {
      this.pending = null;
    }
  }

  recover(reason) {
    if (this.read || this.baseline === null || this.socket?.readyState !== 1) return;
    this.read = { afterSeq: this.last, reason, time: performance.now() };
    this.requests.push({ ...this.read });
    this.write({ type: "getChatMessages", payload: { afterSeq: this.last } });
  }

  startPolling() {
    clearInterval(this.poll);
    this.poll = setInterval(() => {
      try {
        if (this.read && performance.now() - this.read.time > 6000) throw new Error("Таймаут getChatMessages");
        this.recover("timer");
      } catch (error) { this.error = error; }
    }, 2000);
  }

  send(text, commandId = id()) {
    if (this.pending) throw new Error("Предыдущая отправка ещё не подтверждена/не показана");
    this.pending = { commandId, text, confirmed: false };
    this.write({ type: "sendMessage", commandId, payload: { text } });
    this.render();
    return commandId;
  }

  async sendAndWait(text) {
    const commandId = this.send(text);
    await this.wait(() => this.pending === null, "подтверждение и отображение сообщения");
    return this.confirms.get(commandId);
  }

  retry() {
    if (!this.pending || this.baseline === null) throw new Error("Нет команды для повтора/начальной границы");
    this.write({ type: "sendMessage", commandId: this.pending.commandId, payload: { text: this.pending.text } });
  }

  disconnect() {
    this.closed = true;
    clearInterval(this.poll);
    this.poll = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.render();
  }

  async leave() {
    this.signal = null;
    this.fault = null;
    this.error = null;
    clearInterval(this.poll);
    if (this.socket?.readyState !== 1) {
      try { await this.connect({ forLeave: true }); }
      catch (error) {
        this.disconnect();
        throw error;
      }
    }
    if (this.socket?.readyState === 1) {
      const commandId = id();
      try {
        this.write({ type: "leaveRoom", commandId, payload: {} });
        await until(() => {
          const confirm = this.confirms.get(commandId);
          if (confirm && confirm.left !== true) throw new Error("Gateway не подтвердил left=true");
          if (confirm) return true;
          if (this.error) throw this.error;
          return false;
        }, "leaveRoom", 3000);
        await this.onLeft?.();
      } finally { this.disconnect(); }
    } else throw new Error("Не удалось выйти: WebSocket закрыт, сессия сохранена для повтора");
  }
}
