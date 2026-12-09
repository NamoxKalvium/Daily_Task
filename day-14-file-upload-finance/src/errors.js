export class AppError extends Error {
  /**
   * @param {string} message - Safe user-facing error message.
   * @param {number} statusCode - HTTP status code.
   * @param {string} code - Machine-readable error code.
   * @param {object} [details] - Optional structured details (never internal paths).
   */
  constructor(message, statusCode, code, details = undefined) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message, details) {
    super(message, 400, "VALIDATION_ERROR", details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super(message, 401, "UNAUTHORIZED");
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "You do not have permission to access this resource") {
    super(message, 403, "FORBIDDEN");
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super(message, 404, "NOT_FOUND");
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = "File exceeds maximum allowed size") {
    super(message, 413, "PAYLOAD_TOO_LARGE");
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(message = "Unsupported or mismatched file type") {
    super(message, 415, "UNSUPPORTED_MEDIA_TYPE");
  }
}

export class UnprocessableEntityError extends AppError {
  constructor(message, details) {
    super(message, 422, "UNPROCESSABLE_ENTITY", details);
  }
}
