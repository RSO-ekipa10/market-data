import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply as Reply, FastifyRequest as Request } from "fastify";
import { HistoryPaused, Unavailable, UseCaseError, ValidationFailed } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// Errors become HTTP answers in this file only, as RFC 9457 problem details. The GraphQL endpoint takes the code and
// status of an error from describeError and answers in GraphQL's own shape (graphql/errors.ts).
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** API routes live under the gateway prefix /v1; the health probes do not. */
const API_PATH = /^\/v1(?:[/?]|$)/;

/**
 * Answers that may contain private data must not be cached by anyone. Every /v1/ answer gets the header, also
 * problem details and the 404 for unknown paths; the health probes get none.
 */
export function noStoreForApi(request: Request, reply: Reply): void {
  if (!API_PATH.test(request.url)) return;
  reply.header("cache-control", "private, no-store");
}

/** An error that already is an HTTP answer: status, stable code, and optional response headers. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/** Members present in every problem; an extension member with one of these names is dropped, never merged over it. */
const RESERVED_MEMBERS: ReadonlySet<string> = new Set(["type", "title", "status", "detail", "instance", "code", "errors"]);

/** The body of an answer. Beyond the fixed members it may hold extension members (RFC 9457 section 3.2). */
export type Problem = Record<string, unknown> & {
  status: number;
  code: string;
  detail: string;
  title: string;
  type: string;
  instance: string;
};

/** Turns Dates into ISO 8601 text so an extension member looks like the same field in a regular answer. */
function toJsonValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, toJsonValue(inner)]));
}

export function extensionMembers(details: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const extensions = Object.entries(details).filter(([name]) => !RESERVED_MEMBERS.has(name));
  return Object.fromEntries(extensions.map(([name, value]) => [name, toJsonValue(value)]));
}

interface ProblemInput {
  status: number;
  code: string;
  detail: string;
  details?: Readonly<Record<string, unknown>>;
  /** The request's fields at fault. */
  errors?: readonly FieldError[];
}

function toProblem(request: Request, { status, code, detail, details = {}, errors = [] }: ProblemInput): Problem {
  const [path = request.url] = request.url.split("?");
  return {
    ...extensionMembers(details),
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: path,
    code,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function sendProblem(reply: Reply, problem: Problem, headers: Record<string, string> = {}): Reply {
  return reply.code(problem.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(problem);
}

/** The error's HTTP status; libraries and plugins sometimes set a non-number statusCode, which counts as a 500. */
function statusOf(error: FastifyError): number {
  return typeof error.statusCode === "number" ? error.statusCode : 500;
}

/**
 * Fastify raises some errors before any route matches (a path parameter over the limit, a malformed URL). They become
 * problems with fixed texts too, because Fastify's own message repeats the whole URL.
 */
export function frameworkErrorHandler(error: FastifyError, request: Request, reply: Reply): void {
  // The onSend hook does not run for these answers, so the header is added here.
  noStoreForApi(request, reply);
  const status = statusOf(error);
  let input: ProblemInput;
  if (status === 414) input = { status, code: "uri_too_long", detail: "A path parameter is too long" };
  else if (status >= 400 && status < 500) input = { status, code: "bad_request", detail: "The request URL is invalid" };
  else input = { status: 500, code: "internal_error", detail: "The service failed to handle the request" };
  sendProblem(reply, toProblem(request, input));
  // No hook runs for this answer either, so the metrics are told here.
  request.server.recordFrameworkError?.(request, reply);
}

/** Whether an error of a use case is the database out of reach or too busy; src/main.ts passes the real check. */
export type IsUnavailable = (error: unknown) => boolean;

const DATABASE_RETRY_SECONDS = 5;
const never: IsUnavailable = () => false;

/** What an error means to a caller: the single mapping from an error to a status and a stable code. */
export interface ErrorDescription {
  /** True for an error nobody anticipated: the caller gets a fixed text and the service logs the error. */
  unexpected: boolean;
  status: number;
  /** Stable machine-readable code, for example `not_found`. */
  code: string;
  detail: string;
  headers: Record<string, string>;
  /** Unfiltered extension members of the error; see extensionMembers. */
  details: Readonly<Record<string, unknown>>;
  errors?: readonly FieldError[];
}

const STATUS_OF_KIND: Readonly<Record<UseCaseErrorKind, number>> = { validation: 400, not_found: 404, conflict: 409, unavailable: 503 };

function describeUseCaseError(error: UseCaseError): ErrorDescription {
  return {
    unexpected: false,
    status: STATUS_OF_KIND[error.kind],
    code: error.code,
    detail: error.message,
    headers: error instanceof Unavailable ? { "retry-after": String(error.retryAfterSeconds) } : {},
    details: error.extensions,
    errors: error instanceof ValidationFailed ? error.fields : [],
  };
}

/** One entry for each failure of a route's schema, named as the caller wrote the field. */
function describeInvalidRequest(error: FastifyError): ErrorDescription {
  const errors = (error.validation ?? []).map(({ instancePath, params, message = "is invalid" }) => {
    const { missingProperty, additionalProperty } = params as { missingProperty?: string; additionalProperty?: string };
    const field = missingProperty ?? additionalProperty ?? instancePath.split("/")[1] ?? error.validationContext ?? "request";
    return { field, message };
  });
  const summary = errors.map(({ field, message }) => `${field} ${message}`).join("; ");
  return { unexpected: false, status: 400, code: "validation_failed", detail: `The request is invalid: ${summary}`, headers: {}, details: {}, errors };
}

export function describeError(error: FastifyError | HttpError | UseCaseError, isUnavailable = never): ErrorDescription {
  if (error instanceof UseCaseError) return describeUseCaseError(error);
  if (error instanceof HttpError) {
    const { status, code, headers } = error;
    return { unexpected: false, status, code, headers, detail: error.message, details: {} };
  }
  if (error.validation) return describeInvalidRequest(error);
  const status = statusOf(error);
  if (status < 400 || status >= 500) {
    // Every route only reads, so asking again is always safe.
    if (isUnavailable(error)) {
      return describeUseCaseError(new Unavailable("database_unavailable", DATABASE_RETRY_SECONDS, "The data cannot be read just now; try again shortly"));
    }
    return {
      unexpected: true,
      status: 500,
      code: "internal_error",
      headers: {},
      detail: "The service failed to handle the request",
      details: {},
    };
  }
  return { unexpected: false, status, code: "bad_request", headers: {}, detail: error.message, details: {} };
}

/** What the service's log gets about a failed request; the caller's answer says no more than its code. */
export function logFailure(log: Request["log"], { unexpected, code }: ErrorDescription, error: unknown): void {
  if (unexpected) log.error({ err: error }, "Unhandled error");
  else if (code === "database_unavailable") log.warn({ err: error }, "The database is unavailable");
}

/** The answer for a path or method that no route serves; a problem like every other answer of the API. */
export function notFoundHandler(request: Request, reply: Reply): Reply {
  return sendProblem(reply, toProblem(request, { status: 404, code: "not_found", detail: "No such resource" }));
}

const paused = new WeakSet<Request>();

/** Whether the request asked for the history while it is paused: a 503 for the caller, and no failure of the service. */
export const refusedWhilePaused = (request: Request): boolean => paused.has(request);

export function registerProblemHandlers(app: FastifyInstance, isUnavailable?: IsUnavailable): void {
  app.setNotFoundHandler(notFoundHandler);
  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => {
    const described = describeError(error, isUnavailable);
    logFailure(request.log, described, error);
    if (error instanceof HistoryPaused) paused.add(request);
    const { status, code, detail, details, errors } = described;
    return sendProblem(reply, toProblem(request, { status, code, detail, details, errors }), described.headers);
  });
}
