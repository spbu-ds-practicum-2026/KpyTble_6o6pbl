import type { ChatMessage, ChatMessagesEvent } from "../api/protocol";

export const CHAT_TAIL_INTERVAL_MS = 2000;

export class ChatSync {
  initialSeq: number | null = null;
  afterSeq: number | null = null;
  requestAfter: number | null = null;
  private requestedAt = 0;
  messages: ChatMessage[] = [];
  private buffer = new Map<number, ChatMessage>();
  pending: { id: string; text: string; confirmedSeq?: number } | null = null;

  startSend(text: string, send: (text: string) => string): void {
    if (this.initialSeq === null) throw new Error("Чат ещё не подключён");
    if (this.pending) throw new Error("Предыдущее сообщение ещё не подтверждено или не показано");
    this.pending = { id: send(text), text };
  }

  retrySend(send: (text: string, id: string) => void): void {
    if (this.initialSeq !== null && this.pending) send(this.pending.text, this.pending.id);
  }

  get gap(): number | null {
    return this.afterSeq !== null && this.buffer.size ? this.afterSeq + 1 : null;
  }

  reset(initialSeq: number | null): void {
    this.initialSeq = this.afterSeq = initialSeq;
    this.requestAfter = null;
    this.messages = [];
    this.buffer.clear();
    if (this.pending) delete this.pending.confirmedSeq;
  }

  receive(message: ChatMessage): void {
    if (this.afterSeq === null || message.messageSeq <= this.afterSeq) return;
    this.buffer.set(message.messageSeq, message);
    while (true) {
      const next = this.buffer.get(this.afterSeq + 1);
      if (!next) break;
      this.afterSeq = next.messageSeq;
      this.buffer.delete(next.messageSeq);
      this.messages.push(next);
    }
    this.finishIfShown();
  }

  request(send: (afterSeq: number) => void, now = performance.now()): void {
    if (this.afterSeq === null ||
        (this.requestAfter !== null && now - this.requestedAt < CHAT_TAIL_INTERVAL_MS)) return;
    send(this.afterSeq);
    this.requestAfter = this.afterSeq;
    this.requestedAt = now;
  }

  receivePage(page: ChatMessagesEvent): boolean {
    if (page.afterSeq !== this.requestAfter) return false;
    this.requestAfter = null;
    for (const message of page.messages) this.receive(message);
    // Don't loop on a malformed or empty page claiming there are more results.
    return page.hasMore && this.afterSeq !== null && this.afterSeq > page.afterSeq;
  }

  confirm(id: string | undefined, seq: number): void {
    if (this.pending && this.pending.id === id && Number.isInteger(seq)) {
      this.pending.confirmedSeq = seq;
      this.finishIfShown();
    }
  }

  private finishIfShown(): void {
    const seq = this.pending?.confirmedSeq;
    // afterSeq starts at initialSeq, so a confirmation below the boundary
    // releases the composer without adding an old message to the feed.
    if (seq !== undefined && this.afterSeq !== null && seq <= this.afterSeq) {
      this.pending = null;
    }
  }
}
