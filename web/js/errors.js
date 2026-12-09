/** A failure with a message fit to show the learner (`APIError` in API.swift). */
export class APIError extends Error {
  constructor(message) {
    super(message);
    this.name = "APIError";
  }
}

/** A failure with an HTTP-like status, as the Python server answered it (`LocalAPIError`). */
export class LocalAPIError extends APIError {
  constructor(status, message) {
    super(message);
    this.name = "LocalAPIError";
    this.status = status;
  }
}

/** Thrown out of a flow that was cancelled (Swift's `CancellationError`). Never shown. */
export class CancellationError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancellationError";
  }
}
