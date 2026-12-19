package plotina.gateway.websocket;

import java.io.IOException;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.*;
import org.springframework.web.socket.handler.TextWebSocketHandler;
import plotina.gateway.http.ApiResponses.*;
import plotina.gateway.http.ApiResponses.Error;
import plotina.gateway.http.ContractValidation;
import plotina.gateway.http.GatewayException;
import plotina.gateway.http.ServiceClient;
import plotina.gateway.websocket.ConnectionRegistry.Connection;
import plotina.gateway.websocket.SocketResponses.*;

@Component
public class GatewayWebSocketHandler extends TextWebSocketHandler {
  private static final Logger log = LoggerFactory.getLogger(GatewayWebSocketHandler.class);
  private static final Map<String, String> ROOM_COMMANDS = Map.of(
      "playpause", "playpause", "setPlayback", "set_playback", "nextVideo", "next", "seek", "seek",
      "addVideo", "add_video", "removeVideo", "remove_video",
      "changeQueue", "change_queue", "setSettings", "set_settings");
  private static final Set<String> READS = Set.of("getState", "getChatSeq", "getChatMessages");
  private final ObjectMapper mapper;
  private final ServiceClient services;
  private final SocketPresence presence;
  private final ConnectionRegistry registry;
  private final WebSocketSender sender;
  private final RoomBroadcaster broadcaster;
  private final long heartbeatTimeout;
  // No Chat HTTP request on the initial room-state path or the heartbeat scheduler.
  private final ExecutorService chatInitialization = Executors.newVirtualThreadPerTaskExecutor();

  public GatewayWebSocketHandler(ObjectMapper mapper, ServiceClient services, SocketPresence presence,
      ConnectionRegistry registry, WebSocketSender sender, RoomBroadcaster broadcaster,
      @Value("${gateway.heartbeat-timeout-ms:10000}") long heartbeatTimeout) {
    this.mapper = mapper;
    this.services = services;
    this.presence = presence;
    this.registry = registry;
    this.sender = sender;
    this.broadcaster = broadcaster;
    this.heartbeatTimeout = heartbeatTimeout;
  }

  @PreDestroy void stop() { chatInitialization.shutdownNow(); }

  @Override
  public void afterConnectionEstablished(WebSocketSession socket) {
    socket.setTextMessageSizeLimit(64 * 1024);
    registry.register(socket);
  }

  @Override
  protected void handleTextMessage(WebSocketSession socket, TextMessage message) throws IOException {
    Connection connection = registry.get(socket.getId());
    if (connection == null) return;
    String commandId = null;
    String commandType = null;
    try {
      JsonNode request;
      try { request = mapper.readTree(message.getPayload()); }
      catch (IOException exception) { throw new GatewayException(422, "invalid_payload", "Invalid JSON"); }
      if (request == null || !request.isObject()) ContractValidation.invalid("Expected a JSON object");
      if (request.path("commandId").isTextual()) {
        String id = request.path("commandId").textValue();
        if (!id.isBlank() && id.codePointCount(0, id.length()) <= 128) commandId = id;
      }
      String type = ContractValidation.text(request, "type");
      if ("pong".equals(type)) {
        acknowledgePong(connection, request);
        return;
      }
      if (!ROOM_COMMANDS.containsKey(type) && !READS.contains(type)
          && !Set.of("leaveRoom", "sendMessage").contains(type)) {
        ContractValidation.invalid("Unknown message type");
      }
      if (READS.contains(type)) {
        ContractValidation.fields(request, "getState".equals(type) ? Set.of("roomId", "requestId") : Set.of(),
            "type", "token", "payload");
      } else {
        ContractValidation.fields(request, "type", "commandId", "token", "payload");
        if (commandId == null) ContractValidation.invalid("Invalid commandId");
      }
      String token = ContractValidation.text(request, "token");
      String roomHint = roomHint(request);
      String requestId = requestId(request);
      JsonNode payload = request.path("payload");
      ContractValidation.payload(type, payload);
      if (!READS.contains(type)) commandType = type;
      if (connection.token != null && !connection.token.equals(token)) {
        throw new GatewayException(401, "unauthorized", "Cannot change the session of an open connection");
      }
      boolean initialized = connection.ready;
      if (!initialized) initialize(connection, token, roomHint, requestId);
      else {
        presence.requireCurrent(connection);
        if (roomHint != null && !roomHint.equals(connection.roomId)) {
          throw new GatewayException(403, "wrong_room", "Session belongs to another room");
        }
      }
      if ("getState".equals(type)) {
        if (initialized) sendCurrent(connection, State.reply(roomState(connection), requestId));
      } else {
        dispatch(connection, type, commandId, payload);
      }
    } catch (GatewayException exception) {
      if (commandType != null) {
        var entry = exception.status() >= 500 ? log.atWarn() : log.atInfo();
        entry.log("Command not confirmed: type={} commandId={} roomId={} connectionId={} status={} code={}",
            commandType, logValue(commandId), logValue(connection.roomId), socket.getId(),
            exception.status(), logValue(exception.error().code()));
      }
      sendError(connection, commandId, exception.error());
    } catch (IOException exception) {
      log.warn("WebSocket delivery failed for connection {}", socket.getId());
      terminate(connection, CloseStatus.SERVER_ERROR);
    } catch (RuntimeException exception) {
      log.error("Unexpected WebSocket command failure for connection {}", socket.getId());
      sendError(connection, commandId, new Error("internal_error", "Internal gateway error"));
    }
  }

  private static String logValue(String value) {
    // Keep client and upstream identifiers on one log line, even with control characters.
    return value == null ? "-" : value.replaceAll("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]", "_");
  }

  private static String roomHint(JsonNode request) {
    if (!request.has("roomId")) return null;
    String value = ContractValidation.text(request, "roomId");
    try {
      UUID id = UUID.fromString(value);
      if (id.toString().equalsIgnoreCase(value)) return id.toString();
    } catch (IllegalArgumentException ignored) { }
    throw new GatewayException(422, "invalid_payload", "roomId must be a UUID");
  }

  private static String requestId(JsonNode request) {
    if (!request.has("requestId")) return null;
    JsonNode id = request.get("requestId");
    if (!id.isTextual() || id.textValue().isEmpty()) {
      ContractValidation.invalid("requestId must be a non-empty string");
    }
    return id.textValue();
  }

  private void acknowledgePong(Connection connection, JsonNode request) {
    ContractValidation.fields(request, "type", "pigId");
    String pigId = ContractValidation.text(request, "pigId");
    synchronized (connection) {
      if (pigId.equals(connection.pigId)) connection.pigId = null;
    }
  }

  private void dispatch(Connection connection, String type, String commandId, JsonNode payload) throws IOException {
    String path = "/rooms/" + connection.roomId;
    switch (type) {
      case "getChatSeq" -> {
        ensureChatReady(connection);
        sendCurrent(connection, new SequenceConfirm(chatSequence(connection)));
      }
      case "getChatMessages" -> {
        ensureChatReady(connection);
        long afterSeq = payload.path("afterSeq").longValue();
        synchronized (connection) {
          if (afterSeq < connection.initialSeq) {
            ContractValidation.invalid("afterSeq precedes the current connection's chat baseline");
          }
        }
        var result = services.chat("GET", path + "/messages?afterSeq=" + afterSeq,
            connection.token, null, ChatMessages.class);
        validateChatPage(afterSeq, result);
        sendCurrent(connection, new RecoveredChat(result));
      }
      case "leaveRoom" -> {
        presence.leave(connection);
        log.info("Room accepted leave: commandId={} roomId={} connectionId={}",
            logValue(commandId), logValue(connection.roomId), connection.socket.getId());
        try { sender.send(connection.socket, new LeaveConfirm(commandId)); }
        finally {
          close(connection, CloseStatus.NORMAL);
          refreshRoom(connection.roomId);
        }
      }
      case "sendMessage" -> {
        ensureChatReady(connection);
        var result = services.chat("POST", path + "/messages", connection.token,
            new ChatCommand(commandId, payload.path("text").textValue()), ChatCommandResult.class);
        if (result.message() == null || result.duplicate() == null) throw badGateway("Invalid chat command result");
        log.info("Chat accepted sendMessage: commandId={} roomId={} connectionId={} messageSeq={} duplicate={}",
            logValue(commandId), logValue(connection.roomId), connection.socket.getId(),
            result.message().messageSeq(), result.duplicate());
        // A request already in flight during replacement can still have been committed.
        try { sendCurrent(connection, new ChatConfirm(commandId, result)); }
        finally {
          var event = new Message(result.message());
          if (result.duplicate()) broadcaster.broadcastChatRetry(connection.roomId, event, connection);
          else broadcaster.broadcast(connection.roomId, event);
        }
      }
      default -> {
        var result = presence.onCurrent(connection, () -> services.room("POST", path + "/commands", connection.token,
            new RoomCommand(commandId, ROOM_COMMANDS.get(type), payload), RoomCommandResult.class));
        if (result.state() == null || result.duplicate() == null) throw badGateway("Invalid room command result");
        log.info("Room accepted command: type={} commandId={} roomId={} connectionId={} stateVersion={} duplicate={}",
            type, logValue(commandId), logValue(connection.roomId), connection.socket.getId(),
            result.state().stateVersion(), result.duplicate());
        try { sendCurrent(connection, new RoomConfirm(commandId, result)); }
        finally {
          if (!result.duplicate()) broadcaster.broadcast(connection.roomId, new State(result.state()));
        }
      }
    }
  }

  private void initialize(Connection connection, String token, String roomHint, String requestId) throws IOException {
    var activation = presence.connect(connection, token, roomHint);
    if (activation.previous() != null) close(activation.previous(), CloseStatus.NORMAL);
    RoomState state = roomState(connection);
    synchronized (connection) {
      presence.requireCurrent(connection);
      sender.send(connection.socket, State.reply(state, requestId));
      connection.ready = true;
    }
    log.info("WebSocket joined room: roomId={} connectionId={} replacedConnectionId={}",
        logValue(connection.roomId), connection.socket.getId(),
        activation.previous() == null ? "-" : activation.previous().socket.getId());
    // Reconciliation distributes presence changes without injecting an extra snapshot into other command replies.
    scheduleChat(connection);
  }

  private RoomState roomState(Connection connection) {
    return services.room("GET", "/rooms/" + connection.roomId, connection.token, null, RoomState.class);
  }

  private long chatSequence(Connection connection) {
    ChatSequence seq = services.chat("GET", "/rooms/" + connection.roomId + "/messages/seq",
        connection.token, null, ChatSequence.class);
    if (seq.messageSeq() == null || seq.messageSeq() < 0) throw badGateway("Invalid chat sequence response");
    return seq.messageSeq();
  }

  private void ensureChatReady(Connection connection) throws IOException {
    synchronized (connection.chatInitialization) {
      presence.requireCurrent(connection);
      if (connection.chatReady) return;
      synchronized (connection) { connection.chatInitializing = true; }
      try {
        long baseline = chatSequence(connection);
        RoomState state = roomState(connection);
        synchronized (connection) {
          presence.requireCurrent(connection);
          sender.send(connection.socket, new State(state, baseline));
          connection.initialSeq = baseline;
          for (Message pending : connection.pendingChat) {
            if (pending.message().messageSeq() > baseline) sender.send(connection.socket, pending);
          }
          connection.chatReady = true;
        }
      } finally {
        synchronized (connection) {
          connection.chatInitializing = false;
          connection.pendingChat.clear();
        }
      }
    }
  }

  private void scheduleChat(Connection connection) {
    synchronized (connection) {
      if (!registry.contains(connection) || !connection.ready || connection.chatReady || connection.chatScheduled) return;
      connection.chatScheduled = true;
    }
    chatInitialization.execute(() -> {
      try { ensureChatReady(connection); }
      catch (GatewayException ignored) { /* Retry a fresh baseline without blocking the room. */ }
      catch (IOException | IllegalStateException exception) { terminate(connection, CloseStatus.SERVER_ERROR); }
      finally { synchronized (connection) { connection.chatScheduled = false; } }
    });
  }

  @Scheduled(fixedDelayString = "${gateway.chat-recovery-ms:5000}")
  public void recoverChats() { registry.all().forEach(this::scheduleChat); }

  private void sendCurrent(Connection connection, Event event) throws IOException {
    synchronized (connection) {
      presence.requireCurrent(connection);
      sender.send(connection.socket, event);
    }
  }

  private void sendError(Connection connection, String commandId, Error error) {
    synchronized (connection) {
      if (!registry.contains(connection)) return;
      try {
        sender.send(connection.socket, new ErrorConfirm(commandId, error));
        return;
      } catch (IOException | IllegalStateException ignored) { }
    }
    terminate(connection, CloseStatus.SERVER_ERROR);
  }

  @Override
  public void afterConnectionClosed(WebSocketSession socket, CloseStatus status) {
    Connection connection = registry.get(socket.getId());
    if (connection != null) publish(presence.disconnect(connection));
  }

  @Override
  public void handleTransportError(WebSocketSession socket, Throwable exception) {
    Connection connection = registry.get(socket.getId());
    if (connection != null) terminate(connection, CloseStatus.SERVER_ERROR);
  }

  private void terminate(Connection connection, CloseStatus status) {
    try { close(connection, status); }
    finally { publish(presence.disconnect(connection)); }
  }

  private static void close(Connection connection, CloseStatus status) {
    try { if (connection.socket.isOpen()) connection.socket.close(status); }
    catch (IOException | IllegalStateException ignored) { }
  }

  private void publish(SocketPresence.Update update) {
    if (update != null) broadcaster.broadcast(update.roomId(), new State(update.state()));
  }

  @Scheduled(fixedDelayString = "${gateway.presence-retry-ms:1000}")
  public void retryDisconnects() { presence.retry(this::publish); }

  @Scheduled(fixedDelayString = "${gateway.heartbeat-interval-ms:5000}")
  public void heartbeat() {
    long now = System.currentTimeMillis();
    for (Connection connection : registry.all()) {
      CloseStatus status = null;
      synchronized (connection) {
        if (!connection.socket.isOpen() || connection.deliveryFailed) status = CloseStatus.SERVER_ERROR;
        else if (connection.pigId != null && now - connection.pigSentAt >= heartbeatTimeout) {
          log.info("WebSocket pong timeout: roomId={} connectionId={} pigId={} waitedMs={}",
              logValue(connection.roomId), connection.socket.getId(), connection.pigId, now - connection.pigSentAt);
          status = CloseStatus.SESSION_NOT_RELIABLE;
        } else if (!connection.ready && now - connection.openedAt >= heartbeatTimeout) {
          status = CloseStatus.SESSION_NOT_RELIABLE;
        } else if (connection.pigId == null) {
          connection.pigId = UUID.randomUUID().toString();
          connection.pigSentAt = now;
          try { sender.send(connection.socket, new Pig(connection.pigId)); }
          catch (IOException | IllegalStateException exception) { status = CloseStatus.SERVER_ERROR; }
        }
      }
      if (status != null) terminate(connection, status);
    }
  }

  // Room Service can change state independently, e.g. when the host grace period ends.
  @Scheduled(fixedDelayString = "${gateway.state-refresh-ms:1000}")
  public void reconcile() {
    registry.all().stream().filter(c -> c.ready).map(c -> c.roomId).distinct().forEach(this::refreshRoom);
  }

  private void refreshRoom(String room) {
    for (Connection connection : registry.findByRoom(room)) {
      if (!connection.ready) continue;
      try {
        broadcaster.broadcast(room, new State(roomState(connection)));
        return;
      } catch (GatewayException exception) {
        if (exception.status() != 401 && exception.status() != 403) return;
      }
    }
  }

  private static void validateChatPage(long afterSeq, ChatMessages result) {
    if (result.afterSeq() == null || result.afterSeq() != afterSeq || result.messageSeq() == null
        || result.messageSeq() < 0 || result.messages() == null || result.messages().size() > 100
        || result.hasMore() == null) throw badGateway("Invalid chat history response");
    long last = afterSeq;
    for (ChatMessage message : result.messages()) {
      if (message == null || message.messageSeq() <= last || message.messageSeq() > result.messageSeq()) {
        throw badGateway("Invalid chat history order");
      }
      last = message.messageSeq();
    }
    if (result.hasMore() && result.messages().isEmpty()) throw badGateway("Invalid chat history page");
  }

  private static GatewayException badGateway(String message) { return new GatewayException(502, "bad_gateway", message); }

  private record RoomCommand(@JsonProperty("command_id") String commandId,
      String type, JsonNode payload) {}
  private record ChatCommand(@JsonProperty("command_id") String commandId, String text) {}
}
