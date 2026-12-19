export type ApiErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429 | 503;

/** Error with a stable machine-readable code, rendered as { error: { code, message } }. */
export class ApiError extends Error {
  constructor(
    public status: ApiErrorStatus,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export const unauthorized = () => new ApiError(401, 'unauthorized', 'Please log in');
export const forbidden = (msg = 'You do not have access to this') => new ApiError(403, 'forbidden', msg);
export const notFound = (what = 'Resource') => new ApiError(404, 'not_found', `${what} not found`);
