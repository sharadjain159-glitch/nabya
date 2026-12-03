import type { ErrorRequestHandler } from "express";

function databaseCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const item = error as { code?: unknown; cause?: unknown };
    if (typeof item.code === "string" && /^[0-9A-Z]{5}$/.test(item.code))
      return item.code;
    error = item.cause;
  }
  return undefined;
}

export function apiErrorDetails(error: unknown) {
  const code = databaseCode(error);
  if (code === "42P01" || code === "42703") {
    return {
      status: 503,
      body: {
        code: "database_schema_outdated",
        error:
          "A required database update has not been applied. Ask an administrator to check System setup, then retry.",
      },
    };
  }
  const status =
    error && typeof error === "object" && "status" in error
      ? error.status
      : undefined;
  if (status === 413)
    return {
      status: 413,
      body: { code: "request_too_large", error: "The request is too large." },
    };
  if (status === 400)
    return {
      status: 400,
      body: {
        code: "invalid_request",
        error: "The request could not be read. Check its format and try again.",
      },
    };
  return {
    status: 500,
    body: {
      code: "internal_error",
      error:
        "The request could not be completed. Retry, or contact support if it continues.",
    },
  };
}

export const apiErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const failure = apiErrorDetails(error);
  // Never log raw database errors: they can contain SQL and private values.
  req.log?.error(
    { code: failure.body.code, databaseCode: databaseCode(error) },
    "API request failed",
  );
  res.status(failure.status).json(failure.body);
};
