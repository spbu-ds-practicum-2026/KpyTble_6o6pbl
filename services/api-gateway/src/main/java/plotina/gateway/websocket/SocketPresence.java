package plotina.gateway.websocket;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;
import org.springframework.stereotype.Component;
import plotina.gateway.http.ApiResponses.LeaveResult;
import plotina.gateway.http.ApiResponses.RoomState;
import plotina.gateway.http.GatewayException;
import plotina.gateway.http.ServiceClient;
import plotina.gateway.session.SessionDirectory;
import plotina.gateway.websocket.ConnectionRegistry.Connection;

/** Single-Gateway ownership of live sockets. Room Service remains the session authority. */
@Component
class SocketPresence {
  private final Map<String, Connection> active = new ConcurrentHashMap<>();
  private final Map<String, String> pendingDisconnects = new ConcurrentHashMap<>();
  // Fixed stripes avoid retaining one lock per token. A transition holds only one stripe.
  private final Object[] locks = new Object[128];
  private final ServiceClient services;
  private final SessionDirectory sessions;
  private final ConnectionRegistry registry;

  SocketPresence(ServiceClient services, SessionDirectory sessions, ConnectionRegistry registry) {
    this.services = services;
    this.sessions = sessions;
    this.registry = registry;
    for (int i = 0; i < locks.length; i++) locks[i] = new Object();
  }

  private Object lock(String token) { return locks[Math.floorMod(token.hashCode(), locks.length)]; }

  Activation connect(Connection connection, String token, String roomHint) {
    synchronized (lock(token)) {
      synchronized (connection) {
        if (!registry.contains(connection) || !connection.socket.isOpen()) throw unauthorized();
        if (connection.token != null && !connection.token.equals(token)) throw unauthorized();
        connection.token = token;
      }
      String room = sessions.resolve(token, roomHint);
      RoomState state;
      try {
        state = services.room("POST", path(room, "connect"), token, null, RoomState.class);
      } catch (GatewayException exception) {
        // A timeout may follow a committed connect. Retry cleanup only if nobody owns this token.
        if (exception.status() >= 500 && !active.containsKey(token)) pendingDisconnects.putIfAbsent(token, room);
        throw exception;
      }
      if (state == null) throw new GatewayException(502, "bad_gateway", "Missing room state");
      Connection previous = active.put(token, connection);
      pendingDisconnects.remove(token);
      if (previous != null && previous != connection) registry.remove(previous);
      connection.roomId = room;
      sessions.remember(token, room);
      return new Activation(previous == connection ? null : previous);
    }
  }

  <T> T onCurrent(Connection connection, Supplier<T> operation) {
    synchronized (lock(connection.token)) {
      requireCurrent(connection);
      return operation.get();
    }
  }

  void requireCurrent(Connection connection) {
    if (active.get(connection.token) != connection || !registry.contains(connection)) throw unauthorized();
  }

  void leave(Connection connection) {
    onCurrent(connection, () -> {
      String token = connection.token;
      LeaveResult result = services.room("POST", path(connection.roomId, "leave"), token, null, LeaveResult.class);
      if (result == null || !result.left()) throw new GatewayException(502, "bad_gateway", "Invalid leave response");
      active.remove(token, connection);
      pendingDisconnects.remove(token);
      sessions.forget(token);
      registry.remove(connection);
      return null;
    });
  }

  Update disconnect(Connection connection) {
    String token;
    synchronized (connection) {
      if (!registry.remove(connection)) return null;
      token = connection.token;
    }
    if (token == null) return null;
    synchronized (lock(token)) {
      if (!active.remove(token, connection)) return null;
      pendingDisconnects.put(token, connection.roomId);
      return notifyDisconnected(token, connection.roomId);
    }
  }

  void retry(java.util.function.Consumer<Update> publish) {
    pendingDisconnects.forEach((token, room) -> {
      Update update = null;
      synchronized (lock(token)) {
        if (!active.containsKey(token) && room.equals(pendingDisconnects.get(token))) {
          update = notifyDisconnected(token, room);
        }
      }
      if (update != null) publish.accept(update);
    });
  }

  private Update notifyDisconnected(String token, String room) {
    try {
      RoomState state = services.room("POST", path(room, "disconnect"), token, null, RoomState.class);
      if (state == null) return null;
      pendingDisconnects.remove(token, room);
      return new Update(room, state);
    } catch (GatewayException exception) {
      if (exception.status() < 500) pendingDisconnects.remove(token, room);
      return null;
    }
  }

  private static GatewayException unauthorized() {
    return new GatewayException(401, "unauthorized", "Connection is no longer active");
  }

  private static String path(String room, String action) { return "/rooms/" + room + "/" + action; }

  record Activation(Connection previous) {}
  record Update(String roomId, RoomState state) {}
}
