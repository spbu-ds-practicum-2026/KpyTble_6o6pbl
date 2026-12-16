package plotina.gateway.room;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import plotina.gateway.http.ApiResponses.Entry;
import plotina.gateway.http.ContractValidation;
import plotina.gateway.http.GatewayException;
import plotina.gateway.http.ServiceClient;
import plotina.gateway.session.SessionDirectory;
import plotina.gateway.websocket.RoomBroadcaster;
import plotina.gateway.websocket.SocketResponses.State;

@RestController
@RequestMapping("/rooms")
public class RoomController {
  private final ServiceClient services;
  private final SessionDirectory sessions;
  private final RoomBroadcaster broadcaster;

  public RoomController(ServiceClient services, SessionDirectory sessions, RoomBroadcaster broadcaster) {
    this.services = services;
    this.sessions = sessions;
    this.broadcaster = broadcaster;
  }

  @PostMapping
  public ResponseEntity<Entry> create(@RequestBody JsonNode request) {
    ContractValidation.fields(request, "display_name", "control_mode");
    validateName(request);
    ContractValidation.mode(request, "control_mode");
    return enter("/rooms", request);
  }

  @PostMapping("/join")
  public ResponseEntity<Entry> join(@RequestBody JsonNode request) {
    ContractValidation.fields(request, "invite_code", "display_name");
    validateName(request);
    if (!ContractValidation.text(request, "invite_code").matches("[A-Za-z0-9_-]{1,32}")) {
      ContractValidation.invalid("Invalid invite code");
    }
    return enter("/rooms/join", request);
  }

  private static void validateName(JsonNode request) {
    String name = ContractValidation.text(request, "display_name");
    if (name.codePointCount(0, name.length()) > 100) ContractValidation.invalid("display_name is too long");
  }

  private ResponseEntity<Entry> enter(String path, JsonNode request) {
    Entry response = services.room("POST", path, null, request, Entry.class);
    if (response.token() == null || response.roomId() == null || response.participant() == null
        || response.state() == null) {
      throw new GatewayException(502, "bad_gateway", "Invalid room entry response");
    }
    sessions.remember(response.token(), response.roomId());
    broadcaster.broadcast(response.roomId(), new State(response.state()));
    return ResponseEntity.status(201).body(response);
  }
}
