import { GraphQLError } from "graphql";
import type { FastifyBaseLogger, FastifyError } from "fastify";
import { UseCaseError } from "../../usecases/errors.js";
import { describeError, extensionMembers, logFailure } from "../problems.js";
import type { ErrorDescription, IsUnavailable } from "../problems.js";

// Every entry of an answer's `errors` is made here, so this is the one place where a failure of the endpoint gets its
// code (ERROR_CODES). The codes of the REST API come from describeError; the endpoint adds its own.

/** Every code an entry can carry: the error counter starts each at 0 and counts any other as "unknown". */
export const ERROR_CODES = [
  "internal_error",
  "bad_request",
  "validation_failed",
  "unauthorized",
  "forbidden",
  "identity_provider_unavailable",
  "method_not_allowed",
  "not_found",
  "updating",
  "tenant_not_ready",
  "history_paused",
  "database_unavailable",
  "graphql_syntax_error",
  "graphql_validation_failed",
  "depth_limit_exceeded",
  "complexity_limit_exceeded",
  "introspection_disabled",
] as const;

export interface ErrorEntry {
  message: string;
  locations?: GraphQLError["locations"];
  path?: GraphQLError["path"];
  extensions: Record<string, unknown>;
}

/** The entry of an error that REST would answer with a problem: the same code, status and extension members. */
export function entryOf({ code, status, detail, details, errors, headers }: ErrorDescription): ErrorEntry {
  const retryAfter = headers["retry-after"];
  return {
    message: detail,
    extensions: {
      ...extensionMembers(details),
      code,
      status,
      ...(errors !== undefined && errors.length > 0 && { fields: errors }),
      ...(retryAfter !== undefined && { retryAfterSeconds: Number(retryAfter) }),
    },
  };
}

const place = ({ locations, path }: GraphQLError): Partial<ErrorEntry> => ({ ...(locations && { locations }), ...(path && { path }) });

const refused = (error: GraphQLError, message: string, code: string): ErrorEntry => ({
  message,
  ...place(error),
  extensions: { code, status: 400 },
});

export const syntaxEntry = (error: GraphQLError): ErrorEntry => refused(error, error.message, "graphql_syntax_error");

// "Did you mean ...?" would hand out the names of a schema that cannot be introspected.
const SUGGESTION = / Did you mean .*\?$/s;

// A read that fails for a page of markets fails the field of each with the same error; the log needs it once.
const logged = new WeakSet<Error>();

/** The entry of an error that graphql reports, from a field that failed or from a query that cannot run. */
export function graphqlEntry(error: GraphQLError, log: FastifyBaseLogger, hideSuggestions: boolean, isUnavailable: IsUnavailable): ErrorEntry {
  const cause = error.originalError;
  if (cause instanceof UseCaseError) return { ...entryOf(describeError(cause, isUnavailable)), ...place(error) };
  // Only a field that ran has a path: whatever else failed there is a bug, and its text stays in the log.
  if (error.path !== undefined) {
    const err = cause ?? error;
    // Only a database that is away says more than "internal_error": whatever else a field throws stays in the log.
    const described = describeError((isUnavailable(err) ? err : new Error()) as FastifyError, isUnavailable);
    if (!logged.has(err)) {
      if (described.unexpected) log.error({ err, path: error.path }, "A GraphQL field failed");
      else logFailure(log, described, err);
    }
    logged.add(err);
    return { ...entryOf(described), ...place(error) };
  }
  // The limits and the scalars name their code themselves.
  if (typeof error.extensions["code"] === "string") {
    return { message: error.message, ...place(error), extensions: { status: 400, ...error.extensions } };
  }
  const message = hideSuggestions ? error.message.replace(SUGGESTION, "") : error.message;
  return refused(error, message, "graphql_validation_failed");
}

/** The errors that mercurius throws for a query that cannot run; null when the thrown value is something else. */
export function queryErrors(thrown: unknown): GraphQLError[] | null {
  const errors = (thrown as { errors?: unknown } | null)?.errors;
  return Array.isArray(errors) && errors.length > 0 && errors.every((error) => error instanceof GraphQLError) ? errors : null;
}
