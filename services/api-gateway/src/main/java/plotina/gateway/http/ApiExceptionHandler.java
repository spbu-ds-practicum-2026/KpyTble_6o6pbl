package plotina.gateway.http;

import plotina.gateway.http.ApiResponses.ErrorResponse;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice
public class ApiExceptionHandler {

  @ExceptionHandler(GatewayException.class)
  public ResponseEntity<ErrorResponse> handleGateway(GatewayException exception) {
    return ResponseEntity.status(exception.status()).body(new ErrorResponse(exception.error()));
  }

  @ExceptionHandler(HttpMessageNotReadableException.class)
  public ResponseEntity<ErrorResponse> handleInvalidJson(HttpMessageNotReadableException exception) {
    return handleGateway(new GatewayException(422, "invalid_payload", "Expected a valid JSON request body"));
  }

}
