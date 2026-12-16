package plotina.gateway.http;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** Wire responses shared by REST and WebSocket. Snake-case names match the service contract. */
public final class ApiResponses {
  private ApiResponses() {}

  public record Error(String code, String message) {}
  public record ErrorResponse(Error error) {}

  public record Participant(String id, @JsonProperty("display_name") String displayName,
      String role, boolean connected) {}
  public record Video(String id, String url, int position) {}
  public record Playback(@JsonProperty("video_id") String videoId,
      @JsonProperty("position_seconds") double positionSeconds,
      @JsonProperty("is_playing") boolean playing) {}
  public record RoomState(String status, @JsonProperty("control_mode") String controlMode,
      @JsonProperty("censorship_enabled") Boolean censorshipEnabled,
      @JsonProperty("state_version") long stateVersion,
      @JsonProperty("current_video_id") String currentVideoId, Playback playback,
      List<Video> queue, List<Participant> participants) {}
  public record Entry(@JsonProperty("room_id") String roomId,
      @JsonProperty("invite_code") String inviteCode, @JsonProperty("invite_link") String inviteLink,
      String token, Participant participant, RoomState state) {}
  public record RoomCommandResult(@JsonProperty("command_id") String commandId, Boolean duplicate,
      RoomState state) {}
  public record LeaveResult(boolean left) {}

  public record ChatMessage(@JsonProperty("message_id") String messageId, long messageSeq,
      @JsonProperty("participant_id") String participantId,
      @JsonProperty("display_name") String displayName, String text,
      @JsonProperty("created_at") String createdAt) {}
  public record ChatCommandResult(@JsonProperty("command_id") String commandId, Boolean duplicate,
      ChatMessage message) {}
  public record ChatSequence(Long messageSeq) {}
  public record ChatMessages(Long afterSeq, List<ChatMessage> messages, Long messageSeq, Boolean hasMore) {}
}
