class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
  static badRequest(m)   { return new ApiError(400, m); }
  static unauthorized(m) { return new ApiError(401, m); }
  static forbidden(m)    { return new ApiError(403, m); }
  static notFound(m)     { return new ApiError(404, m); }
  static conflict(m)         { return new ApiError(409, m); }
  static tooManyRequests(m)  { return new ApiError(429, m); }
  static serviceUnavailable(m) { return new ApiError(503, m); }
}
module.exports = ApiError;
