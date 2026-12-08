/**
 * Errors that are safe to show to the agent. Their messages are short,
 * actionable and never contain credentials.
 */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

/** The agent asked for something invalid (unknown field, bad key, ...). */
export class InvalidRequestError extends UserFacingError {
  override name = "InvalidRequestError";
}

/** The request was valid but is not allowed by this server's configuration. */
export class ForbiddenOperationError extends UserFacingError {
  override name = "ForbiddenOperationError";
}

/** The OData service answered with an error or something unusable. */
export class ODataServiceError extends UserFacingError {
  override name = "ODataServiceError";
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}
