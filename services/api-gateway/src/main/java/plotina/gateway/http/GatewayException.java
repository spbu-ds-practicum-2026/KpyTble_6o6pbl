package plotina.gateway.http;

import plotina.gateway.http.ApiResponses.Error;

public class GatewayException extends RuntimeException {
  private final int status;
  private final Error error;

  public GatewayException(int status, String code, String message) {
    super(message);
    this.status = status;
    this.error = new Error(code, message);
  }

  public int status() { return status; }
  public Error error() { return error; }
}
