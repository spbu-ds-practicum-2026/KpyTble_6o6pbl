package plotina.gateway.session;

import java.util.concurrent.ConcurrentHashMap;
import java.util.Map;
import org.springframework.stereotype.Component;
import plotina.gateway.http.GatewayException;

/** Routing hints issued by create/join, NOT authorization or a source of roles. */
@Component
public class SessionDirectory {
  private final Map<String, String> rooms = new ConcurrentHashMap<>();

  public void remember(String token, String roomId) { rooms.put(token, roomId); }
  public void forget(String token) { rooms.remove(token); }

  public String resolve(String token, String roomHint) {
    String room = rooms.get(token);
    if (room == null) room = roomHint;
    if (room == null) throw new GatewayException(401, "unauthorized", "Unknown session; roomId is required to resume it");
    if (roomHint != null && !room.equals(roomHint)) {
      throw new GatewayException(403, "wrong_room", "Session belongs to another room");
    }
    return room;
  }
}
