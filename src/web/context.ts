import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import type { Options as AjvOptions, SchemaObject } from "ajv";
import addFormats from "ajv-formats";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { frameworkErrorHandler, noStoreForApi, registerProblemHandlers } from "./problems.js";
import type { IsUnavailable } from "./problems.js";

export interface RegisteredRoute {
  method: string;
  url: string;
}

/** What tracing needs of the application. */
export interface AppTracing {
  fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">;
  attach(app: FastifyInstance): void;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every registered route, read by the contract tests. */
    registeredRoutes: RegisteredRoute[];
  }
  interface FastifyRequest {
    correlationId: string;
  }
}

// Only characters that are harmless in log lines and response headers.
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Fastify allows 100 characters in a path parameter by default; a longer one ends in the 414 problem of frameworkErrorHandler. */
const MAX_PARAM_LENGTH = 512;

// Report all errors at once and keep unknown properties, so that a schema with additionalProperties: false rejects them.
const SHARED_AJV_OPTIONS: AjvOptions = { allErrors: true, removeAdditional: false, useDefaults: true, allowUnionTypes: true };

function newAjv(coerceTypes: AjvOptions["coerceTypes"]): Ajv {
  const ajv = new Ajv({ ...SHARED_AJV_OPTIONS, coerceTypes });
  addFormats.default(ajv);
  return ajv;
}

/** A body must match its schema exactly. Query, path and headers are text on the wire, so they are coerced (?limit=25). */
function useStrictBodyValidation(app: FastifyInstance): void {
  const forBody = newAjv(false);
  const forRest = newAjv("array");
  app.setValidatorCompiler(({ schema, httpPart }) => (httpPart === "body" ? forBody : forRest).compile(schema as SchemaObject));
}

/**
 * Callers such as curl or fetch wrappers send Content-Type: application/json on requests without a body. An empty body
 * then counts as absent instead of a 400. Anything else still goes through Fastify's own parser (it guards against
 * prototype poisoning and rejects malformed JSON), and a route whose schema requires a body answers 400 without one.
 */
function allowEmptyJsonBody(app: FastifyInstance): void {
  const defaultParser = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    // parseAs "string" never yields a Buffer; the conversion only satisfies the type.
    const raw = typeof body === "string" ? body : body.toString("utf8");
    if (raw.length === 0) return done(null, undefined);
    // The parser reports through `done`; the promise its type allows is never returned.
    void defaultParser(request, raw, done);
  });
}

function recordRoutes(app: FastifyInstance): void {
  const routes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", routes);
  app.addHook("onRoute", ({ method, url }) => {
    routes.push(...[method].flat().map((verb) => ({ method: verb, url })));
  });
}

/** Adopts X-Correlation-Id from the caller when it is well formed, otherwise creates one; echoes it and adds it to the request log. */
function correlateRequests(app: FastifyInstance): void {
  app.decorateRequest("correlationId", "");
  app.addHook("onRequest", (request, reply, done) => {
    const offered = request.headers["x-correlation-id"];
    const id = typeof offered === "string" && SAFE_CORRELATION_ID.test(offered) ? offered : randomUUID();
    request.correlationId = id;
    reply.header("x-correlation-id", id);
    request.log = reply.log = request.log.child({ correlationId: id });
    done();
  });
}

/**
 * The application without routes: request ids, correlation, strict validation, problem details, the no-store header
 * of the API and the route list for the contract tests. buildApp adds the routes.
 */
export function createBaseApp(options: { logger: PinoLogger; bodyLimit: number; isUnavailable?: IsUnavailable; tracing?: AppTracing }): FastifyInstance {
  // Widened from pino's Logger: the instance type is not tied to one logger implementation.
  const loggerInstance: FastifyBaseLogger = options.logger;
  const app: FastifyInstance = Fastify({
    ...options.tracing?.fastifyOptions,
    bodyLimit: options.bodyLimit,
    exposeHeadRoutes: false,
    frameworkErrors: frameworkErrorHandler,
    genReqId: () => randomUUID(),
    loggerInstance,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
  });

  useStrictBodyValidation(app);
  allowEmptyJsonBody(app);
  recordRoutes(app);
  app.decorateRequest("caller", null);
  // Before every other hook: what they do belongs to the trace too.
  options.tracing?.attach(app);
  correlateRequests(app);

  // Every /v1/ answer carries Cache-Control: private, no-store (see noStoreForApi).
  app.addHook("onSend", (request, reply, payload, done) => {
    noStoreForApi(request, reply);
    done(null, payload);
  });

  registerProblemHandlers(app, options.isUnavailable);
  return app;
}
