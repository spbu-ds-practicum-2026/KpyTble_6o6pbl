// Explicit in-memory simulation. A DEMO PASS is not an integration-test result.
export class DemoGateway {
  constructor() { this.rooms = new Map(); this.tokens = new Map(); }
  async entry(path, body) {
    let room;
    if (path === "/rooms") {
      room = { room_id: `demo-${this.rooms.size + 1}`, invite_code: `invite-${this.rooms.size + 1}`, messages: [], commands: new Map(), sockets: new Set() };
      this.rooms.set(room.invite_code, room);
    } else room = this.rooms.get(body.invite_code);
    const token = `demo-token-${this.tokens.size + 1}`;
    const session = { token, room_id: room.room_id, invite_code: room.invite_code, display_name: body.display_name };
    this.tokens.set(token, { room, session });
    return session;
  }
  socket(session) {
    const { room } = this.tokens.get(session.token);
    const socket = {
      readyState: 0,
      emit(frame) { setTimeout(() => { if (socket.readyState === 1) socket.onmessage?.({ data: JSON.stringify(frame) }); }, 0); },
      close() { socket.readyState = 3; room.sockets.delete(socket); setTimeout(() => socket.onclose?.(), 0); },
      send: raw => {
        const request = JSON.parse(raw);
        if (request.type === "getState") {
          room.sockets.add(socket);
          socket.emit({ type: "sendState", state: {}, initialMessageSeq: room.messages.length });
        } else if (request.type === "sendMessage") {
          const key = `${session.token}:${request.commandId}`;
          let message = room.commands.get(key);
          const duplicate = !!message;
          if (!message) {
            message = { message_id: `message-${room.messages.length + 1}`, messageSeq: room.messages.length + 1, participant_id: session.token.replace("token", "participant"), display_name: session.display_name, text: request.payload.text, created_at: new Date().toISOString() };
            room.messages.push(message);
            room.commands.set(key, message);
          }
          socket.emit({ type: "commandConfirm", commandId: request.commandId, duplicate, message });
          for (const peer of room.sockets) peer.emit({ type: "sendMessage", message });
        } else if (request.type === "getChatMessages") {
          const messages = room.messages.filter(message => message.messageSeq > request.payload.afterSeq);
          socket.emit({ type: "chatMessages", afterSeq: request.payload.afterSeq, messageSeq: room.messages.length, messages: messages.slice(0, 100), hasMore: messages.length > 100 });
        } else if (request.type === "leaveRoom") socket.emit({ type: "commandConfirm", commandId: request.commandId, left: true });
      }
    };
    setTimeout(() => { socket.readyState = 1; socket.onopen?.(); }, 0);
    return socket;
  }
}
