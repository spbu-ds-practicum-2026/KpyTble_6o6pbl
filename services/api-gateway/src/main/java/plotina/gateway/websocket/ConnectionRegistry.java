package plotina.gateway.websocket;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.WebSocketSession;
import plotina.gateway.websocket.SocketResponses.Message;

@Component
public class ConnectionRegistry {
  private final Map<String, Connection> connections = new ConcurrentHashMap<>();

  public void register(WebSocketSession socket) {
    connections.put(socket.getId(), new Connection(socket));
  }

  Connection get(String id) { return connections.get(id); }
  boolean remove(Connection connection) { return connections.remove(connection.socket.getId(), connection); }
  boolean contains(Connection connection) { return get(connection.socket.getId()) == connection; }
  List<Connection> all() { return List.copyOf(connections.values()); }

  List<Connection> findByRoom(String roomId) {
    return connections.values().stream().filter(c -> roomId.equals(c.roomId)).toList();
  }

  static class Connection {
    final WebSocketSession socket;
    final long openedAt = System.currentTimeMillis();
    final Object chatInitialization = new Object();
    volatile String token;
    volatile String roomId;
    volatile boolean ready;
    volatile boolean deliveryFailed;
    volatile boolean chatReady;
    // Access these fields under the connection monitor.
    String pigId;
    long pigSentAt;
    long initialSeq;
    boolean chatInitializing;
    boolean chatScheduled;
    final List<Message> pendingChat = new ArrayList<>();

    Connection(WebSocketSession socket) { this.socket = socket; }
  }
}
