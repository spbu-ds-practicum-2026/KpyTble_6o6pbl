package plotina.gateway.websocket;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;
import plotina.gateway.http.ApiResponses.*;
import plotina.gateway.http.ApiResponses.Error;

public final class SocketResponses {
  private SocketResponses() {}

  interface Event {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record State(String type, RoomState state, Long initialMessageSeq, String requestId) implements Event {
    public State(RoomState state) { this(state, null); }
    public State(RoomState state, Long initialMessageSeq) { this("sendState", state, initialMessageSeq, null); }

    static State reply(RoomState state, String requestId) {
      return new State("sendState", state, null, requestId);
    }
  }

  public record Message(String type, ChatMessage message) implements Event {
    Message(ChatMessage message) { this("sendMessage", message); }
  }

  record Pig(String type, String pigId) implements Event {
    Pig(String pigId) { this("pig", pigId); }
  }

  record RoomConfirm(String type, String commandId, boolean duplicate, RoomState state) implements Event {
    RoomConfirm(String commandId, RoomCommandResult result) {
      this("commandConfirm", commandId, result.duplicate(), result.state());
    }
  }

  record ChatConfirm(String type, String commandId, boolean duplicate, ChatMessage message) implements Event {
    ChatConfirm(String commandId, ChatCommandResult result) {
      this("commandConfirm", commandId, result.duplicate(), result.message());
    }
  }

  record LeaveConfirm(String type, String commandId, boolean left) implements Event {
    LeaveConfirm(String commandId) { this("commandConfirm", commandId, true); }
  }

  record SequenceConfirm(String type, long messageSeq) implements Event {
    SequenceConfirm(long messageSeq) { this("commandConfirm", messageSeq); }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  record ErrorConfirm(String type, String commandId, Error error) implements Event {
    ErrorConfirm(String commandId, Error error) { this("commandConfirm", commandId, error); }
  }

  record RecoveredChat(String type, long afterSeq, List<ChatMessage> messages,
      long messageSeq, boolean hasMore) implements Event {
    RecoveredChat(ChatMessages result) {
      this("chatMessages", result.afterSeq(), result.messages(), result.messageSeq(), result.hasMore());
    }
  }
}
