package plotina.gateway;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.*;
import java.util.List;
import java.util.Set;
import java.util.concurrent.*;
import com.sun.net.httpserver.HttpServer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.*;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import static org.junit.jupiter.api.Assertions.*;

/** Real Gateway HTTP and WebSocket sockets; upstream HTTP fixtures implement the contract only. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
    "gateway.allowed-origins=http://frontend.test:3000",
    "gateway.state-refresh-ms=3600000", "gateway.heartbeat-interval-ms=3600000"})
class ContractIntegrationTest {
  static final ObjectMapper JSON = new ObjectMapper();
  static final List<Call> calls = new CopyOnWriteArrayList<>();
  static final HttpServer room = fixture(false);
  static final HttpServer chat = fixture(true);
  static volatile String failureCode;
  static volatile boolean duplicate;
  static volatile long chatSeq;
  static volatile boolean chatUnavailable;
  static final String ROOM_ID = "d029bd7a-e8a1-44f8-bc6f-c45ed48483a8";
  static final Set<String> leftTokens = ConcurrentHashMap.newKeySet();
  static final String STATE = """
      {"status":"active","control_mode":"host_only","censorship_enabled":false,"state_version":3,
       "current_video_id":null,"playback":{"video_id":null,"position_seconds":0.0,"is_playing":false},
       "queue":[],"participants":[{"id":"participant-1","display_name":"Alice","role":"host","connected":true}]}
      """;
  static final String CHAT_MESSAGE = """
      {"message_id":"message-1","messageSeq":43,"participant_id":"participant-1",
       "display_name":"Alice","text":"Привет!","created_at":"2026-11-19T12:00:00Z"}
      """;
  @LocalServerPort int port;
  @Autowired ObjectMapper mapper;
  final HttpClient client = HttpClient.newHttpClient();

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry registry) {
    registry.add("gateway.room-service-url", () -> "http://localhost:" + room.getAddress().getPort());
    registry.add("gateway.chat-service-url", () -> "http://localhost:" + chat.getAddress().getPort());
  }

  static HttpServer fixture(boolean isChat) {
    try {
      HttpServer server = HttpServer.create(new InetSocketAddress("localhost", 0), 0);
      server.createContext("/", exchange -> {
        String body = new String(exchange.getRequestBody().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        String path = exchange.getRequestURI().getPath();
        String method = exchange.getRequestMethod();
        String query = exchange.getRequestURI().getRawQuery();
        String auth = exchange.getRequestHeaders().getFirst("Authorization");
        calls.add(new Call(isChat, method, path, query, auth, body));
        int status = 200;
        String response;
        if (isChat && chatUnavailable) {
          status = 503;
          response = "{\"error\":{\"code\":\"service_unavailable\",\"message\":\"Chat unavailable\"}}";
        } else if (path.endsWith("/commands") && failureCode != null) {
          status = 403;
          response = "{\"error\":{\"code\":\"" + failureCode + "\",\"message\":\"Rejected\"}}";
        } else if (path.equals("/rooms") || path.equals("/rooms/join")) {
          status = 201;
          String name = JSON.readTree(body).path("display_name").asText();
          response = "{\"room_id\":\"" + ROOM_ID + "\",\"invite_code\":\"invite\","
              + "\"invite_link\":\"http://localhost:3000/rooms/invite\",\"token\":\"" + name
              + "-token\",\"participant\":{\"id\":\"participant-1\",\"display_name\":\"" + name
              + "\",\"role\":\"host\",\"connected\":true},\"state\":" + STATE + "}";
        } else if ("Bearer invalid".equals(auth) || (auth != null && leftTokens.contains(auth))) {
          status = 401;
          response = "{\"error\":{\"code\":\"unauthorized\",\"message\":\"Invalid token\"}}";
        } else if (path.endsWith("/messages/seq")) response = "{\"messageSeq\":" + chatSeq + "}";
        else if (path.endsWith("/commands")) {
          response = "{\"command_id\":\"" + JSON.readTree(body).path("command_id").asText()
              + "\",\"duplicate\":" + duplicate + ",\"state\":" + STATE + "}";
        } else if (path.endsWith("/messages") && "GET".equals(method)) {
          long afterSeq = Long.parseLong(query.substring("afterSeq=".length()));
          response = "{\"afterSeq\":" + afterSeq + ",\"messageSeq\":" + chatSeq + ",\"hasMore\":false,\"messages\":["
              + (afterSeq < 43 && chatSeq >= 43 ? CHAT_MESSAGE : "") + "]}";
        } else if (path.endsWith("/messages")) {
          chatSeq = 43;
          response = "{\"command_id\":\"cmd-1\",\"duplicate\":" + duplicate + ",\"message\":" + CHAT_MESSAGE + "}";
        } else if (path.endsWith("/leave")) {
          leftTokens.add(auth);
          response = "{\"left\":true}";
        } else response = STATE;
        byte[] bytes = response.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
      });
      server.start();
      return server;
    } catch (IOException exception) { throw new ExceptionInInitializerError(exception); }
  }

  @BeforeEach void reset() {
    calls.clear();
    leftTokens.clear();
    duplicate = false;
    failureCode = null;
    chatSeq = 42;
    chatUnavailable = false;
  }
  @AfterAll static void stopFixtures() { room.stop(0); chat.stop(0); }

  HttpResponse<String> post(String path, String body) throws Exception {
    return client.send(HttpRequest.newBuilder(URI.create("http://localhost:" + port + path))
        .header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(body)).build(),
        HttpResponse.BodyHandlers.ofString());
  }

  void create(String name) throws Exception {
    assertEquals(201, post("/rooms", "{\"display_name\":\"" + name + "\",\"control_mode\":\"host_only\"}").statusCode());
  }

  @Test void createAndJoinMatchContract() throws Exception {
    var response = post("/rooms", "{\"display_name\":\"Alice\",\"control_mode\":\"host_only\"}");
    assertEquals(201, response.statusCode());
    JsonNode body = mapper.readTree(response.body());
    assertEquals("Alice-token", body.path("token").asText());
    assertEquals(mapper.readTree(STATE), body.path("state"));
    assertNull(calls.getFirst().auth());
    response = post("/rooms/join", "{\"invite_code\":\"invite\",\"display_name\":\"Bob\"}");
    assertEquals(201, response.statusCode());
    assertEquals("Bob-token", mapper.readTree(response.body()).path("token").asText());
    assertEquals("/rooms/join", calls.getLast().path());
  }

  @Test void malformedRestUsesContractError() throws Exception {
    for (String body : List.of("{", "{}", "{\"display_name\":\"A\",\"control_mode\":\"admin\"}")) {
      var response = post("/rooms", body);
      assertEquals(422, response.statusCode());
      assertEquals("invalid_payload", mapper.readTree(response.body()).path("error").path("code").asText());
    }
    assertTrue(calls.isEmpty());
  }

  @Test void allowsConfiguredFrontendRestOriginAndRejectsUnknownOrigin() throws Exception {
    for (String origin : List.of("http://frontend.test:3000", "http://untrusted.test:3000")) {
      var request = HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/rooms"))
          .header("Origin", origin)
          .header("Access-Control-Request-Method", "POST")
          .header("Access-Control-Request-Headers", "content-type")
          .method("OPTIONS", HttpRequest.BodyPublishers.noBody()).build();
      var response = client.send(request, HttpResponse.BodyHandlers.ofString());
      if (origin.contains("frontend.test")) {
        assertEquals(200, response.statusCode());
        assertEquals(origin, response.headers().firstValue("Access-Control-Allow-Origin").orElseThrow());
      } else {
        assertEquals(403, response.statusCode());
        assertTrue(response.headers().firstValue("Access-Control-Allow-Origin").isEmpty());
      }
    }
    assertTrue(calls.isEmpty());
  }

  @Test void websocketHandshakeUsesSameOriginAllowlist() throws Exception {
    var listener = new WebSocket.Listener() {};
    var socket = client.newWebSocketBuilder().header("Origin", "http://frontend.test:3000")
        .buildAsync(URI.create("ws://localhost:" + port + "/ws"), listener).join();
    socket.sendClose(1000, "test done").join();
    var exception = assertThrows(CompletionException.class, () -> client.newWebSocketBuilder()
        .header("Origin", "http://untrusted.test:3000")
        .buildAsync(URI.create("ws://localhost:" + port + "/ws"), listener).join());
    assertInstanceOf(WebSocketHandshakeException.class, exception.getCause());
    assertEquals(403, ((WebSocketHandshakeException) exception.getCause()).getResponse().statusCode());
  }

  @ParameterizedTest
  @CsvSource(delimiter = '|', value = {
      "playpause|playpause|{}", "nextVideo|next|{}", "seek|seek|{\"position_seconds\":30}",
      "addVideo|add_video|{\"url\":\"https://rutube.ru/video/abc123/\"}",
      "removeVideo|remove_video|{\"video_id\":\"video-1\"}",
      "changeQueue|change_queue|{\"video_ids\":[\"video-2\",\"video-1\"]}",
      "setPlayback|set_playback|{\"is_playing\":true}",
      "setSettings|set_settings|{\"mode\":\"all\"}",
      "setSettings|set_settings|{\"censorship_enabled\":true}",
      "setSettings|set_settings|{\"mode\":\"host_only\",\"censorship_enabled\":false}"})
  void routesEveryRoomCommand(String type, String upstreamType, String payload) throws Exception {
    create(type);
    try (Peer peer = connect()) {
      peer.send(command(type, type + "-token", payload));
      JsonNode initial = peer.take();
      assertEquals("sendState", initial.path("type").asText());
      assertFalse(initial.has("initialMessageSeq"));
      JsonNode ack = peer.takeWithoutBaseline();
      assertEquals("commandConfirm", ack.path("type").asText());
      assertEquals("cmd-1", ack.path("commandId").asText());
      assertFalse(ack.path("duplicate").asBoolean());
      assertEquals(mapper.readTree(STATE), ack.path("state"));
      JsonNode broadcast = peer.takeWithoutBaseline();
      assertEquals("sendState", broadcast.path("type").asText());
      assertFalse(broadcast.has("commandId"));
      assertFalse(broadcast.has("token"));
      Call call = calls.stream().filter(c -> c.path().endsWith("/commands")).findFirst().orElseThrow();
      assertEquals("POST", call.method());
      assertEquals("Bearer " + type + "-token", call.auth());
      assertEquals(mapper.readTree("{\"command_id\":\"cmd-1\",\"type\":\"" + upstreamType
          + "\",\"payload\":" + payload + "}"), mapper.readTree(call.body()));
    }
  }

  @Test void readsHaveNoCommandIdAndReconnectGetsNewBaseline() throws Exception {
    create("reader");
    for (int attempt = 0; attempt < 2; attempt++) {
      chatSeq = 42 + attempt;
      try (Peer peer = connect()) {
        initialize(peer, "reader-token", chatSeq);
        peer.send(read("getChatSeq", "reader-token", "{}"));
        JsonNode result = peer.take();
        assertEquals(mapper.readTree("{\"type\":\"commandConfirm\",\"messageSeq\":" + chatSeq + "}"), result);
        peer.send("{\"type\":\"getState\",\"token\":\"reader-token\",\"payload\":{}}");
        result = peer.take();
        assertEquals("sendState", result.path("type").asText());
        assertFalse(result.has("initialMessageSeq"));
      }
    }
  }

  @Test void stateRequestIdIsEchoedOnlyInTheDirectReply() throws Exception {
    create("state-host");
    create("state-peer");
    try (Peer host = connect(); Peer member = connect()) {
      initialize(member, "state-peer-token", 42);
      host.send("""
          {"type":"getState","token":"state-host-token","requestId":" initial ","payload":{}}
          """);
      JsonNode initial = host.take();
      assertEquals("sendState", initial.path("type").asText());
      assertEquals(" initial ", initial.path("requestId").textValue());
      assertFalse(initial.has("commandId"));
      assertFalse(initial.has("initialMessageSeq"));
      JsonNode chatReady = host.take();
      assertEquals(42, chatReady.path("initialMessageSeq").asInt(-1));
      assertFalse(chatReady.has("requestId"));

      host.send("""
          {"type":"getState","token":"state-host-token","requestId":"refresh-2","payload":{}}
          """);
      JsonNode reply = host.take();
      assertEquals("sendState", reply.path("type").asText());
      assertEquals("refresh-2", reply.path("requestId").textValue());
      assertFalse(reply.has("commandId"));
      assertFalse(reply.has("initialMessageSeq"));
      assertNull(member.messages.poll(150, TimeUnit.MILLISECONDS));
      assertTrue(calls.stream().filter(c -> !c.chat() && "Bearer state-host-token".equals(c.auth()))
          .allMatch(c -> c.query() == null && c.body().isEmpty()));

      host.send(command("playpause", "state-host-token", "{}"));
      assertEquals("commandConfirm", host.take().path("type").asText());
      JsonNode broadcast = member.take();
      assertEquals("sendState", broadcast.path("type").asText());
      assertFalse(broadcast.has("requestId"));
      assertEquals(broadcast, host.take());
    }
  }

  @Test void chatBroadcastIncludesAuthorAndDuplicateKeepsSequence() throws Exception {
    create("writer");
    try (Peer peer = connect()) {
      initialize(peer, "writer-token", 42);
      peer.send(command("sendMessage", "writer-token", "{\"text\":\"Привет!\"}"));
      JsonNode ack = peer.take();
      assertEquals(mapper.readTree(CHAT_MESSAGE), ack.path("message"));
      JsonNode broadcast = peer.take();
      assertEquals(43, ack.path("message").path("messageSeq").asInt());
      assertEquals("sendMessage", broadcast.path("type").asText());
      assertEquals(ack.path("message"), broadcast.path("message"));
      Call call = calls.stream().filter(c -> c.path().endsWith("/messages")).findFirst().orElseThrow();
      assertEquals("Bearer writer-token", call.auth());
      assertEquals(mapper.readTree("{\"command_id\":\"cmd-1\",\"text\":\"Привет!\"}"), mapper.readTree(call.body()));
      duplicate = true;
      peer.send(command("sendMessage", "writer-token", "{\"text\":\"Привет!\"}"));
      assertTrue(peer.take().path("duplicate").asBoolean());
      assertEquals(broadcast, peer.take());
    }
  }

  @Test void chatRetryAtNewBaselineIsRebroadcastWithoutLeakingOldChatToNewMembers() throws Exception {
    create("retry-writer");
    create("retry-listener");
    create("retry-newcomer");
    String request = command("sendMessage", "retry-writer-token", "{\"text\":\"Привет!\"}");
    try (Peer listener = connect()) {
      initialize(listener, "retry-listener-token", 42);
      JsonNode original;
      try (Peer writer = connect()) {
        initialize(writer, "retry-writer-token", 42);
        writer.send(request);
        original = listener.take();
        assertEquals("sendMessage", original.path("type").asText());
        assertEquals(43, original.path("message").path("messageSeq").asInt());
        // The original writer disconnects without consuming the acknowledgement.
      }
      try (Peer writer = connect(); Peer newcomer = connect()) {
        initialize(writer, "retry-writer-token", 43);
        initialize(newcomer, "retry-newcomer-token", 43);
        duplicate = true;
        writer.send(request);
        JsonNode confirmation = writer.take();
        assertEquals("commandConfirm", confirmation.path("type").asText());
        assertEquals("cmd-1", confirmation.path("commandId").asText());
        assertTrue(confirmation.path("duplicate").asBoolean());
        assertEquals(original.path("message"), confirmation.path("message"));
        assertEquals(original, writer.take());
        JsonNode event = listener.take();
        // The original writer's disconnect can also publish the updated room state.
        if ("sendState".equals(event.path("type").asText())) event = listener.take();
        assertEquals(original, event);
        JsonNode unexpected = newcomer.messages.poll(150, TimeUnit.MILLISECONDS);
        if (unexpected != null && "sendState".equals(unexpected.path("type").asText())) {
          unexpected = newcomer.messages.poll(150, TimeUnit.MILLISECONDS);
        }
        assertNull(unexpected);
      }
    }
  }

  @Test void backendRejectionAndDuplicateStateAreNotBroadcast() throws Exception {
    create("retry");
    try (Peer peer = connect()) {
      initialize(peer, "retry-token", 42);
      failureCode = "host_only_mode";
      peer.send(command("playpause", "retry-token", "{}"));
      assertEquals(mapper.readTree("{\"type\":\"commandConfirm\",\"commandId\":\"cmd-1\","
          + "\"error\":{\"code\":\"host_only_mode\",\"message\":\"Rejected\"}}"), peer.take());
      failureCode = null;
      duplicate = true;
      peer.send(command("playpause", "retry-token", "{}"));
      assertTrue(peer.take().path("duplicate").asBoolean());
      assertNull(peer.messages.poll(150, TimeUnit.MILLISECONDS));
    }
  }

  @Test void invalidMessagesNeverReachServices() throws Exception {
    try (Peer peer = connect()) {
      for (String request : List.of("{", "[]", "null",
          command("seek", "unknown", "{\"position_seconds\":\"30\"}"),
          command("addVideo", "unknown", "{\"url\":\"u\",\"title\":\"forbidden\"}"),
          command("changeQueue", "unknown", "{\"video_ids\":[\"v\",\"v\"]}"),
          "{\"type\":\"getState\",\"token\":\"unknown\",\"requestId\":\"\",\"payload\":{}}",
          "{\"type\":\"getState\",\"token\":\"unknown\",\"requestId\":123,\"payload\":{}}",
          "{\"type\":\"getChatSeq\",\"token\":\"unknown\",\"requestId\":\"r1\",\"payload\":{}}",
          "{\"type\":\"getChatMessages\",\"token\":\"unknown\",\"requestId\":\"r1\",\"payload\":{\"afterSeq\":0}}",
          command("playpause", "unknown", "{}"))) {
        peer.send(request);
        assertTrue(peer.take().has("error"));
      }
      assertTrue(calls.isEmpty());
    }
  }

  @Test void stateBroadcastReachesAnotherMemberWithoutCommandIdOrToken() throws Exception {
    create("host-broadcast");
    create("member-broadcast");
    try (Peer host = connect(); Peer member = connect()) {
      initialize(host, "host-broadcast-token", 42);
      initialize(member, "member-broadcast-token", 42);
      host.send(command("playpause", "host-broadcast-token", "{}"));
      assertEquals("commandConfirm", host.take().path("type").asText());
      JsonNode event = member.take();
      assertEquals("sendState", event.path("type").asText());
      assertEquals(mapper.readTree(STATE), event.path("state"));
      assertFalse(event.has("commandId"));
      assertFalse(event.has("token"));
      assertEquals(event, host.take());
    }
  }

  @Test void cannotSwitchTokenButANewSocketReplacesTheOldOne() throws Exception {
    create("locked-session");
    create("other-session");
    try (Peer first = connect(); Peer second = connect()) {
      initialize(first, "locked-session-token", 42);
      calls.clear();
      first.send(command("playpause", "other-session-token", "{}"));
      assertEquals("unauthorized", first.take().path("error").path("code").asText());
      assertTrue(calls.isEmpty());
      initialize(second, "locked-session-token", 42);
      assertEquals(1000, first.closed.get(3, TimeUnit.SECONDS));
      second.send(command("playpause", "locked-session-token", "{}"));
      assertEquals("cmd-1", second.take().path("commandId").asText());
      assertTrue(calls.stream().noneMatch(c -> c.path().endsWith("/disconnect")));
    }
  }

  @Test void roomHintRestoresAnUncachedRouteThroughRoomConnect() throws Exception {
    try (Peer peer = connect()) {
      peer.send(read("getState", "uncached-token", "{}"));
      assertEquals("unauthorized", peer.take().path("error").path("code").asText());
      assertTrue(calls.isEmpty());

      peer.send("{\"type\":\"getState\",\"token\":\"uncached-token\",\"roomId\":\"" + ROOM_ID + "\",\"payload\":{}}");
      assertFalse(peer.take().has("initialMessageSeq"));
      assertEquals(42, peer.take().path("initialMessageSeq").asInt(-1));
      assertEquals(new Call(false, "POST", "/rooms/" + ROOM_ID + "/connect", null, "Bearer uncached-token", ""),
          calls.getFirst());
    }
  }

  @Test void leaveHasNoBodyAndClosesSocket() throws Exception {
    create("leaver");
    try (Peer peer = connect()) {
      initialize(peer, "leaver-token", 42);
      peer.send(command("leaveRoom", "leaver-token", "{}"));
      assertEquals(mapper.readTree("{\"type\":\"commandConfirm\",\"commandId\":\"cmd-1\",\"left\":true}"), peer.take());
      assertEquals(1000, peer.closed.get(3, TimeUnit.SECONDS));
      Call call = calls.stream().filter(c -> c.path().endsWith("/leave")).findFirst().orElseThrow();
      assertEquals("", call.body());
      assertEquals("Bearer leaver-token", call.auth());
    }
    try (Peer peer = connect()) {
      peer.send("{\"type\":\"getState\",\"token\":\"leaver-token\",\"roomId\":\"" + ROOM_ID + "\",\"payload\":{}}");
      assertEquals("unauthorized", peer.take().path("error").path("code").asText());
      assertEquals(2, calls.stream().filter(c -> c.path().endsWith("/connect")
          && "Bearer leaver-token".equals(c.auth())).count());
    }
  }

  @Test void roomCommandsKeepWorkingWhileChatIsUnavailable() throws Exception {
    create("outage");
    chatUnavailable = true;
    try (Peer peer = connect()) {
      peer.send(read("getState", "outage-token", "{}"));
      JsonNode initial = peer.take();
      assertEquals("sendState", initial.path("type").asText());
      assertFalse(initial.has("initialMessageSeq"));
      peer.send(read("getChatSeq", "outage-token", "{}"));
      assertEquals("service_unavailable", peer.take().path("error").path("code").asText());

      peer.send(command("setSettings", "outage-token", "{\"censorship_enabled\":true}"));
      assertEquals("cmd-1", peer.take().path("commandId").asText());
      assertEquals("sendState", peer.take().path("type").asText());

      chatSeq = 45;
      chatUnavailable = false;
      peer.send(read("getChatSeq", "outage-token", "{}"));
      assertEquals(45, peer.take().path("initialMessageSeq").asInt(-1));
      assertEquals(45, peer.take().path("messageSeq").asInt(-1));
    }
  }

  @Test void recoversLostChatMessagesButDoesNotReadBelowConnectionBaseline() throws Exception {
    create("recovering");
    try (Peer peer = connect()) {
      initialize(peer, "recovering-token", 42);
      peer.send(read("getChatMessages", "recovering-token", "{\"afterSeq\":41}"));
      assertEquals("invalid_payload", peer.take().path("error").path("code").asText());
      assertTrue(calls.stream().noneMatch(c -> c.path().endsWith("/messages")));

      // The message was persisted by Chat, but this socket did not receive a broadcast.
      chatSeq = 43;
      peer.send(read("getChatMessages", "recovering-token", "{\"afterSeq\":42}"));
      assertEquals(mapper.readTree("{\"type\":\"chatMessages\",\"afterSeq\":42,\"messageSeq\":43,"
          + "\"hasMore\":false,\"messages\":[" + CHAT_MESSAGE + "]}"), peer.take());
      Call call = calls.getLast();
      assertTrue(call.chat());
      assertEquals("GET", call.method());
      assertEquals("/rooms/" + ROOM_ID + "/messages", call.path());
      assertEquals("afterSeq=42", call.query());
      assertEquals("Bearer recovering-token", call.auth());
    }
  }

  private static void initialize(Peer peer, String token, long baseline) throws Exception {
    peer.send(read("getState", token, "{}"));
    JsonNode initial = peer.take();
    assertEquals("sendState", initial.path("type").asText());
    assertFalse(initial.has("initialMessageSeq"));
    JsonNode ready = peer.take();
    assertEquals("sendState", ready.path("type").asText());
    assertEquals(baseline, ready.path("initialMessageSeq").asLong(-1));
  }

  private static String read(String type, String token, String payload) {
    return "{\"type\":\"" + type + "\",\"token\":\"" + token + "\",\"payload\":" + payload + "}";
  }

  Peer connect() { return new Peer(client, "ws://localhost:" + port + "/ws"); }
  static String command(String type, String token, String payload) {
    return "{\"type\":\"" + type + "\",\"commandId\":\"cmd-1\",\"token\":\"" + token + "\",\"payload\":" + payload + "}";
  }
  record Call(boolean chat, String method, String path, String query, String auth, String body) {}

  static class Peer implements WebSocket.Listener, AutoCloseable {
    final BlockingQueue<JsonNode> messages = new LinkedBlockingQueue<>();
    final CompletableFuture<Integer> closed = new CompletableFuture<>();
    final StringBuilder buffer = new StringBuilder();
    final WebSocket socket;
    Peer(HttpClient client, String url) { socket = client.newWebSocketBuilder().buildAsync(URI.create(url), this).join(); }
    @Override public void onOpen(WebSocket socket) { socket.request(1); }
    @Override public CompletionStage<?> onText(WebSocket socket, CharSequence text, boolean last) {
      buffer.append(text);
      if (last) {
        try { messages.add(JSON.readTree(buffer.toString())); }
        catch (IOException exception) { throw new RuntimeException(exception); }
        buffer.setLength(0);
      }
      socket.request(1);
      return null;
    }
    @Override public CompletionStage<?> onClose(WebSocket socket, int status, String reason) {
      closed.complete(status);
      return null;
    }
    void send(String text) { socket.sendText(text, true).join(); }
    JsonNode take() throws Exception {
      JsonNode message = messages.poll(5, TimeUnit.SECONDS);
      assertNotNull(message, "Expected a WebSocket message");
      return message;
    }
    JsonNode takeWithoutBaseline() throws Exception {
      JsonNode message = take();
      if (message.has("initialMessageSeq")) {
        assertEquals(42, message.path("initialMessageSeq").asInt());
        return take();
      }
      return message;
    }
    @Override public void close() throws Exception {
      if (!socket.isOutputClosed()) socket.sendClose(1000, "test done").join();
      closed.get(3, TimeUnit.SECONDS);
    }
  }
}
