export class AppError extends Error {
  constructor(status, code, message, details, headers) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers; // e.g. { 'Retry-After': '30' }
  }
}
export const notFound = (msg = 'Resource not found') => new AppError(404, 'NOT_FOUND', msg);
export const forbidden = (msg = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', msg);
export const unauthorized = (msg = 'Sign in to continue') => new AppError(401, 'UNAUTHORIZED', msg);
export const conflict = (code, msg) => new AppError(409, code, msg);
export const badRequest = (code, msg, details) => new AppError(400, code, msg, details);
export const tooMany = (code, msg, retryAfterSec) => new AppError(429, code, msg, undefined, retryAfterSec ? { 'Retry-After': String(retryAfterSec) } : undefined);
export const unavailable = (msg, retryAfterSec = 5) => new AppError(503, 'SERVICE_BUSY', msg, undefined, { 'Retry-After': String(retryAfterSec) });
