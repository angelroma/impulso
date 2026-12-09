// Errors a user can cause carry a status, a short code and a safe message. Anything else is
// reported as a generic failure so SQL or personal data never reaches a client.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ErrorBody {
  status: number;
  code: string;
  message: string;
}

/** Maps SQLite constraint failures that users can cause into short, safe messages. */
export function translateDatabaseError(error: unknown): unknown {
  if (error instanceof ApiError) return error;
  const message = error instanceof Error ? error.message : '';
  if (message.includes('UNIQUE constraint failed')) {
    return new ApiError(409, 'name_taken', 'That name is already used here.');
  }
  if (message.includes('FOREIGN KEY constraint failed')) {
    return new ApiError(
      409,
      'invalid_reference',
      'The change would break a link between records.',
    );
  }
  if (message.includes('CHECK constraint failed')) {
    return new ApiError(
      400,
      'invalid_value',
      'A value is outside the allowed range.',
    );
  }
  return error;
}

export function errorBody(error: unknown): ErrorBody {
  if (error instanceof ApiError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  // Log the error type only; messages can contain SQL or personal data.
  console.error('Unhandled tool error', {
    name: error instanceof Error ? error.name : 'unknown',
  });
  return {
    status: 500,
    code: 'internal_error',
    message: 'The request could not be completed.',
  };
}
