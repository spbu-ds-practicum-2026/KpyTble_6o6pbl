package plotina.gateway.websocket;

import java.io.IOException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import plotina.gateway.websocket.SocketResponses.Event;
import plotina.gateway.websocket.SocketResponses.Message;
import plotina.gateway.websocket.SocketResponses.State;

@Component
public class RoomBroadcaster {
  private static final Logger log = LoggerFactory.getLogger(RoomBroadcaster.class);
  private static final int CHAT_BUFFER_LIMIT = 256;
  private final ConnectionRegistry registry;
  private final WebSocketSender sender;

  public RoomBroadcaster(ConnectionRegistry registry, WebSocketSender sender) {
    this.registry = registry;
    this.sender = sender;
  }

  public void broadcast(String roomId, State state) { broadcast(roomId, state, null); }
  void broadcast(String roomId, Message message) { broadcast(roomId, message, null); }

  void broadcastChatRetry(String roomId, Message message, ConnectionRegistry.Connection requester) {
    broadcast(roomId, message, requester);
  }

  private void broadcast(String roomId, Event event, ConnectionRegistry.Connection retryRequester) {
    for (var connection : registry.findByRoom(roomId)) {
      synchronized (connection) {
        if (!registry.contains(connection) || !connection.socket.isOpen() || connection.deliveryFailed) continue;
        if (event instanceof Message message && !connection.chatReady) {
          // If the bounded buffer fills, the client can still retrieve the missing tail by afterSeq.
          if (connection.chatInitializing && connection.pendingChat.size() < CHAT_BUFFER_LIMIT) {
            connection.pendingChat.add(message);
          }
          continue;
        }
        // A retried command must be rebroadcast to its requester even at or below its new baseline.
        // Other sockets still must not receive chat from before their own baseline.
        if (!connection.ready || (event instanceof Message message && connection != retryRequester
            && message.message().messageSeq() <= connection.initialSeq)) continue;
        try {
          sender.send(connection.socket, event);
          continue;
        } catch (IOException | IllegalStateException exception) {
          connection.deliveryFailed = true;
          log.warn("WebSocket delivery failed for connection {}", connection.socket.getId());
        }
      }
      // Leave removal to the lifecycle handler (or heartbeat if the close callback does not run).
      // Do not close while holding the connection monitor.
      try { connection.socket.close(CloseStatus.SERVER_ERROR); }
      catch (IOException | IllegalStateException ignored) { }
    }
  }
}
