import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { GraphQLError, parse } from "graphql";
import type { DocumentNode } from "graphql";
import mercurius from "mercurius";
import type { MercuriusOptions } from "mercurius";
import type { GraphqlSettings } from "../../usecases/ports/runtime.js";
import { readingTenant, requireReader } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { HttpError, describeError, logFailure, notFoundHandler } from "../problems.js";
import type { IsUnavailable } from "../problems.js";
import type { ReadUseCases } from "../routes/markets.js";
import { entryOf, graphqlEntry, queryErrors, syntaxEntry } from "./errors.js";
import type { ErrorEntry } from "./errors.js";
import { limitRules, selectionLimitError } from "./limits.js";
import { loaders, resolvers } from "./resolvers.js";

export const GRAPHQL_PATH = "/v1/market-data/graphql";

// The same place from src/ and from dist/; the image carries the folder.
const SCHEMA_FILE = new URL("../../../contracts/graphql/schema.graphql", import.meta.url);

// The body limit of the application bounds the variables; these bound what graphql has to work through.
const MAX_QUERY_LENGTH = 10_000;
const MAX_TOKENS = 2_000;
const MAX_VALIDATION_ERRORS = 10;

// One object: an array of queries (batching) is refused. `extensions` is what some clients always send.
const body = {
  type: "object",
  required: ["query"],
  additionalProperties: false,
  properties: {
    query: { type: "string", minLength: 1, maxLength: MAX_QUERY_LENGTH },
    variables: { type: ["object", "null"] },
    operationName: { type: ["string", "null"], maxLength: 200 },
    extensions: { type: ["object", "null"] },
  },
} as const;

interface Body {
  query: string;
  variables?: Record<string, unknown> | null;
  operationName?: string | null;
}

// An async plugin that its type declares as returning nothing.
const engine = mercurius as unknown as FastifyPluginAsync<MercuriusOptions>;

/**
 * The GraphQL endpoint (ADR-023). mercurius runs the queries, but the route is our own: POST only, so that no link can
 * run a query, with the token checks of the REST routes before the body is read, and without an IDE. Every failure is
 * a GraphQL error (errors.ts) with the status REST would give.
 */
export function registerGraphqlEndpoint(
  app: FastifyInstance,
  useCases: ReadUseCases,
  authenticate: RequestHook,
  settings: GraphqlSettings,
  countError: (code: string) => void,
  isUnavailable: IsUnavailable,
): void {
  // Read now, so that a missing file stops the start.
  const schema = readFileSync(SCHEMA_FILE, "utf8");
  const hideSuggestions = !settings.introspection;
  // The `errors` of every answer pass through here, so each entry is counted once.
  const counted = (entries: ErrorEntry[]): ErrorEntry[] => {
    for (const { extensions } of entries) countError(String(extensions["code"]));
    return entries;
  };

  void app.register(
    async (scope) => {
      await scope.register(engine, {
        schema,
        resolvers: resolvers(useCases),
        loaders: loaders(useCases),
        routes: false,
        graphiql: false,
        ide: false,
        subscription: false,
        // The cost of a query depends on its variables, so no verdict can be kept by its text.
        cache: false,
        graphql: { validateOptions: { maxErrors: MAX_VALIDATION_ERRORS } },
        validationRules: ({ variables }) => limitRules(settings, variables),
        errorFormatter: (execution, context) => {
          const log = context.reply?.log ?? scope.log;
          const errors = execution.errors ?? [];
          // No data and no failed field: the operation never started.
          const ran = execution.data !== undefined && execution.data !== null ? true : errors.some((error) => error.path !== undefined);
          return {
            statusCode: ran ? 200 : 400,
            response: { data: ran ? (execution.data ?? null) : undefined, errors: counted(errors.map((error) => graphqlEntry(error, log, hideSuggestions, isUnavailable))) },
          };
        },
      });

      scope.setErrorHandler((error: Parameters<typeof describeError>[0], request, reply) => {
        const described = describeError(error, isUnavailable);
        logFailure(request.log, described, error);
        return reply.code(described.status).headers(described.headers).send({ errors: counted([entryOf(described)]) });
      });
      scope.setNotFoundHandler((request, reply) => {
        if (request.url.split("?")[0] !== GRAPHQL_PATH) return notFoundHandler(request, reply);
        throw new HttpError(405, "method_not_allowed", "The GraphQL endpoint accepts POST only", { allow: "POST" });
      });

      scope.post<{ Body: Body }>(
        "/",
        { onRequest: [authenticate, requireReader], prefixTrailingSlash: "no-slash", schema: { body } },
        async (request, reply) => {
          const { query, variables, operationName } = request.body;
          const context = { tenantId: readingTenant(request) };
          let document: DocumentNode;
          try {
            document = parse(query, { maxTokens: MAX_TOKENS });
          } catch (error) {
            if (!(error instanceof GraphQLError)) throw error;
            return reply.code(400).send({ errors: counted([syntaxEntry(error)]) });
          }
          const refuse = (errors: readonly GraphQLError[]) =>
            reply.code(400).send({ errors: counted(errors.map((error) => graphqlEntry(error, request.log, hideSuggestions, isUnavailable))) });

          const tooLarge = selectionLimitError(document);
          if (tooLarge) return refuse([tooLarge]);
          try {
            // A parsed document: given text, mercurius would also take a syntax tree written as JSON.
            return await reply.graphql(document as unknown as string, context, variables ?? undefined, operationName ?? undefined);
          } catch (error) {
            const errors = queryErrors(error);
            if (errors === null) throw error;
            return refuse(errors);
          }
        },
      );
    },
    { prefix: GRAPHQL_PATH },
  );
}
