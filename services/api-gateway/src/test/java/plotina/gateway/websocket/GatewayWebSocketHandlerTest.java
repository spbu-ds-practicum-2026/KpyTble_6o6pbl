package plotina.gateway.websocket;

import java.io.IOException;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.web.socket.*;
import plotina.gateway.http.ApiResponses.*;
import plotina.gateway.http.GatewayException;
import plotina.gateway.http.ServiceClient;
import plotina.gateway.session.SessionDirectory;
import plotina.gateway.websocket.SocketResponses.Message;
import plotina.gateway.websocket.SocketResponses.State;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class GatewayWebSocketHandlerTest {
  private static final String ROOM = "d029bd7a-e8a1-44f8-bc6f-c45ed48483a8";
  private static final String PATH = "/rooms/" + ROOM;
  private static final String TOKEN = "token";
  private static final RoomState STATE = new RoomState("active", "host_only", false, 10, null,
      new Playback(null, 0, false), List.of(), List.of());
  final ObjectMapper mapper = new ObjectMapper();
  final ServiceClient services = mock(ServiceClient.class);
  final SessionDirectory sessions = new SessionDirectory();
  final ConnectionRegistry registry = new ConnectionRegistry();
  final SocketPresence presence = new SocketPresence(services, sessions, registry);
  final WebSocketSender sender = new WebSocketSender(mapper);
  final RoomBroadcaster broadcaster = new RoomBroadcaster(registry, sender);
  final GatewayWebSocketHandler handler = new GatewayWebSocketHandler(
      mapper, services, presence, registry, sender, broadcaster, 10000);
  WebSocketSession socket;

  @BeforeEach void setup() { socket = socket("one"); }
  @AfterEach void stop() { handler.stop(); }

  private WebSocketSession socket(String id) {
    WebSocketSession result = mock(WebSocketSession.class);
    when(result.getId()).thenReturn(id);
    when(result.isOpen()).thenReturn(true);
    handler.afterConnectionEstablished(result);
    return result;
  }

  private void roomAvailable() {
    when(services.room("POST", PATH + "/connect", TOKEN, null, RoomState.class)).thenReturn(STATE);
    when(services.room("GET", PATH, TOKEN, null, RoomState.class)).thenReturn(STATE);
    when(services.room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class)).thenReturn(STATE);
  }

  private void chatAvailable() {
    when(services.chat("GET", PATH + "/messages/seq", TOKEN, null, ChatSequence.class))
        .thenReturn(new ChatSequence(42L));
  }

  private void connect(WebSocketSession peer) throws IOException {
    send(peer, "{\"type\":\"getState\",\"token\":\"token\",\"roomId\":\"" + ROOM + "\",\"payload\":{}}");
  }

  private void send(WebSocketSession peer, String message) throws IOException {
    handler.handleTextMessage(peer, new TextMessage(message));
  }

  @Test void matchingPongAcknowledgesPig() throws Exception {
    handler.heartbeat();
    var capture = ArgumentCaptor.forClass(TextMessage.class);
    verify(socket).sendMessage(capture.capture());
    var pig = mapper.readTree(capture.getValue().getPayload());
    assertEquals("pig", pig.path("type").asText());
    send(socket, "{\"type\":\"pong\",\"pigId\":\"wrong\"}");
    assertNotNull(registry.get("one").pigId);
    send(socket, "{\"type\":\"pong\",\"pigId\":\"" + pig.path("pigId").asText() + "\"}");
    assertNull(registry.get("one").pigId);
    verifyNoInteractions(services);
  }

  @Test void expiredPigDisconnectsAuthenticatedSocket() throws Exception {
    roomAvailable();
    chatAvailable();
    connect(socket);
    var connection = registry.get("one");
    connection.pigId = "expired";
    connection.pigSentAt = 0;
    handler.heartbeat();
    verify(socket).close(CloseStatus.SESSION_NOT_RELIABLE);
    verify(services).room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class);
    assertNull(registry.get("one"));
  }

  @Test void replacementSurvivesLateCloseAndOldTransportError() throws Exception {
    roomAvailable();
    chatAvailable();
    connect(socket);
    var replacement = socket("two");
    connect(replacement);
    verify(socket).close(CloseStatus.NORMAL);
    handler.afterConnectionClosed(socket, CloseStatus.NORMAL);
    handler.handleTransportError(socket, new IOException("late error"));
    assertNotNull(registry.get("two"));
    verify(services, times(2)).room("POST", PATH + "/connect", TOKEN, null, RoomState.class);
    verify(services, never()).room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class);
    handler.afterConnectionClosed(replacement, CloseStatus.NORMAL);
    verify(services).room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class);
  }

  @Test void failedDisconnectRetriesOnlyUntilTheTokenReconnects() throws Exception {
    roomAvailable();
    chatAvailable();
    connect(socket);
    when(services.room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class))
        .thenThrow(new GatewayException(504, "gateway_timeout", "Room unavailable"))
        .thenThrow(new GatewayException(504, "gateway_timeout", "Room unavailable"))
        .thenReturn(STATE);
    handler.afterConnectionClosed(socket, CloseStatus.NORMAL);
    handler.retryDisconnects();
    connect(socket("two"));
    handler.retryDisconnects();
    verify(services, times(2)).room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class);
  }

  @Test void roomHintIsVerifiedByRoomServiceBeforeBinding() throws Exception {
    when(services.room("POST", PATH + "/connect", TOKEN, null, RoomState.class))
        .thenThrow(new GatewayException(403, "wrong_room", "Wrong room"));
    connect(socket);
    assertEquals("wrong_room", frames(socket).getFirst().path("error").path("code").asText());
    assertNull(registry.get("one").roomId);
    verify(services, never()).chat(any(), any(), any(), any(), any());
    assertThrows(GatewayException.class, () -> sessions.resolve(TOKEN, null));
  }

  @Test void knownRouteCanReconnectWithoutHint() throws Exception {
    roomAvailable();
    chatAvailable();
    connect(socket);
    handler.handleTransportError(socket, new IOException("network down"));
    var replacement = socket("two");
    send(replacement, "{\"type\":\"getState\",\"token\":\"token\",\"payload\":{}}");
    assertEquals("sendState", frames(replacement).getFirst().path("type").asText());
    verify(services, times(2)).room("POST", PATH + "/connect", TOKEN, null, RoomState.class);
    verify(services).room("POST", PATH + "/disconnect", TOKEN, null, RoomState.class);
  }

  @Test void broadcastIsRoomScopedAndContinuesAfterSendFailure() throws Exception {
    var first = registry.get("one");
    first.roomId = "a";
    first.ready = true;
    var second = socket("two");
    registry.get("two").roomId = "a";
    registry.get("two").ready = true;
    var other = socket("other");
    registry.get("other").roomId = "b";
    registry.get("other").ready = true;
    doThrow(new IOException("test")).when(socket).sendMessage(any());
    broadcaster.broadcast("a", new State(STATE));
    verify(second).sendMessage(any());
    verify(other, never()).sendMessage(any());
    verify(socket).close(CloseStatus.SERVER_ERROR);
    assertTrue(first.deliveryFailed);
  }

  @Test void slowChatCannotBlockRoomAndBuffersOnlyMessagesAboveNewBaseline() throws Exception {
    roomAvailable();
    var enteredChat = new CountDownLatch(1);
    var releaseChat = new CountDownLatch(1);
    when(services.chat("GET", PATH + "/messages/seq", TOKEN, null, ChatSequence.class)).thenAnswer(invocation -> {
      enteredChat.countDown();
      assertTrue(releaseChat.await(3, TimeUnit.SECONDS));
      return new ChatSequence(42L);
    });
    when(services.room(eq("POST"), eq(PATH + "/commands"), eq(TOKEN), any(), eq(RoomCommandResult.class)))
        .thenReturn(new RoomCommandResult("cmd", false, STATE));
    try {
      connect(socket);
      assertTrue(enteredChat.await(3, TimeUnit.SECONDS));
      var initial = frames(socket).getFirst();
      assertEquals("sendState", initial.path("type").asText());
      assertFalse(initial.has("initialMessageSeq"));
      send(socket, "{\"type\":\"setSettings\",\"commandId\":\"cmd\",\"token\":\"token\",\"payload\":{\"censorship_enabled\":true}}");
      assertTrue(frames(socket).stream().anyMatch(event -> "cmd".equals(event.path("commandId").asText())));
      for (int seq : List.of(42, 43)) {
        broadcaster.broadcast(ROOM, new Message(new ChatMessage("m" + seq, seq, "participant", "Alice", "text", "time")));
      }
    } finally {
      releaseChat.countDown();
    }
    verify(socket, timeout(3000).times(5)).sendMessage(any());
    var frames = frames(socket);
    assertEquals(42, frames.get(3).path("initialMessageSeq").asLong());
    assertEquals(43, frames.get(4).path("message").path("messageSeq").asLong());
  }

  @Test void unavailableChatRetriesWithFreshBaseline() throws Exception {
    roomAvailable();
    when(services.chat("GET", PATH + "/messages/seq", TOKEN, null, ChatSequence.class))
        .thenThrow(new GatewayException(503, "service_unavailable", "Chat unavailable"));
    connect(socket);
    assertFalse(frames(socket).getFirst().has("initialMessageSeq"));
    handler.reconcile();
    assertTrue(frames(socket).getLast().has("state"));
    doReturn(new ChatSequence(57L)).when(services).chat("GET", PATH + "/messages/seq", TOKEN, null, ChatSequence.class);
    // An explicit chat read also retries initialization and cannot return an old baseline.
    send(socket, "{\"type\":\"getChatSeq\",\"token\":\"token\",\"payload\":{}}");
    var replies = frames(socket);
    assertEquals(57, replies.get(replies.size() - 2).path("initialMessageSeq").asLong());
    assertEquals(57, replies.getLast().path("messageSeq").asLong());
  }

  private List<JsonNode> frames(WebSocketSession peer) throws IOException {
    var capture = ArgumentCaptor.forClass(TextMessage.class);
    verify(peer, atLeastOnce()).sendMessage(capture.capture());
    return capture.getAllValues().stream().map(frame -> {
      try { return mapper.readTree(frame.getPayload()); }
      catch (IOException exception) { throw new AssertionError(exception); }
    }).toList();
  }
}
