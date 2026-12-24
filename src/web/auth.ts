import type { FastifyReply, FastifyRequest } from "fastify";
import { errors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { isUuid } from "../domain/envelope.js";
import { HttpError } from "./problems.js";

// Who is asking (token contract v2). A user belongs to one organization, whose alias is the tenant id, and the group
// there ("/trader" or "/tenant-admin") is the role in it. "platform-admin" is a realm role that runs the platform and
// reads no tenant's data.

export interface AuthOptions {
  issuer: string;
  audience: string;
  /** Finds the key that signed a token: the provider's JWKS in production, a local key in tests. */
  getKey: JWTVerifyGetKey;
  /** Dot path to the realm roles, e.g. "realm_access.roles". */
  rolesClaim: string;
  /** Dot path to the organization claim, e.g. "organization". */
  tenantClaim: string;
}

export interface Caller {
  userId: string;
  /** The organization alias as the token has it, or null. */
  tenantId: string | null;
  isPlatformAdmin: boolean;
  /** True when the organization's groups name exactly one tenant role. */
  hasTenantRole: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set by `authenticate` on the routes that need a token. */
    caller: Caller | null;
  }
}

export type RequestHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

// Asymmetric only: a token signed with a shared secret, or not signed, is never accepted.
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

const TENANT_ROLE_GROUPS = ["/trader", "/tenant-admin"];

const KEY_RETRY_SECONDS = "5";

const unauthorized = (detail: string, challenge = 'Bearer error="invalid_token"'): HttpError =>
  new HttpError(401, "unauthorized", detail, { "www-authenticate": challenge });

const forbidden = (detail: string): HttpError => new HttpError(403, "forbidden", detail);

/** The claim at a dot path, or undefined. */
function claim(source: unknown, path: string): unknown {
  let node = source;
  for (const key of path.split(".")) {
    node = typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined;
  }
  return node;
}

const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

/** The claim is an object keyed by alias; a list of aliases or one alias as text is read too, without groups. */
function organizations(value: unknown): { alias: string; groups: string[] }[] {
  if (typeof value === "string") return [{ alias: value, groups: [] }];
  if (Array.isArray(value)) return texts(value).map((alias) => ({ alias, groups: [] }));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).map(([alias, entry]) => ({ alias, groups: texts(claim(entry, "groups")) }));
}

function callerOf(userId: string, payload: JWTPayload, { rolesClaim, tenantClaim }: AuthOptions): Caller {
  const [organization, another] = organizations(claim(payload, tenantClaim));
  if (another !== undefined) throw unauthorized("The token belongs to more than one organization");
  const roles = new Set(organization?.groups.filter((group) => TENANT_ROLE_GROUPS.includes(group)));
  return {
    userId,
    tenantId: organization?.alias ?? null,
    isPlatformAdmin: texts(claim(payload, rolesClaim)).includes("platform-admin"),
    hasTenantRole: roles.size === 1,
  };
}

/**
 * Whether the key set itself could not be fetched or read, as opposed to a token that fits none of its keys. jose
 * reports a bad HTTP answer as its bare base error, and a dropped connection is not a jose error at all.
 */
function isKeyFetchFailure(error: unknown): boolean {
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return true;
  return !(error instanceof errors.JOSEError) || error.code === errors.JOSEError.code;
}

class KeysUnavailable extends Error {}

function bearerToken(header: string | undefined): string {
  const [, token] = /^Bearer +([^ ]+)$/i.exec(header ?? "") ?? [];
  if (token === undefined) throw unauthorized("The request needs the header Authorization: Bearer <token>", "Bearer");
  return token;
}

/** onRequest hook: checks the token (signature, issuer, audience, expiry) and puts the caller on the request. */
export function authenticate(options: AuthOptions): RequestHook {
  const getKey: JWTVerifyGetKey = async (header, token) => {
    try {
      return await options.getKey(header, token);
    } catch (error) {
      if (isKeyFetchFailure(error)) throw new KeysUnavailable("The signing keys cannot be fetched", { cause: error });
      throw error;
    }
  };

  const verify = async (request: FastifyRequest): Promise<JWTPayload> => {
    const token = bearerToken(request.headers.authorization);
    try {
      const { issuer, audience } = options;
      // Without requiredClaims a token with no exp would never run out.
      return (await jwtVerify(token, getKey, { issuer, audience, algorithms: ALGORITHMS, requiredClaims: ["exp"] })).payload;
    } catch (error) {
      if (error instanceof KeysUnavailable) {
        request.log.warn({ err: error.cause }, error.message);
        throw new HttpError(503, "identity_provider_unavailable", "The token cannot be checked just now; try again shortly", {
          "retry-after": KEY_RETRY_SECONDS,
        });
      }
      request.log.info({ reason: (error as Error).name }, "A token was rejected");
      throw unauthorized("The token is not valid");
    }
  };

  return async (request, reply) => {
    const payload = await verify(request);
    if (!payload.sub) throw unauthorized("The token has no subject");
    const caller = callerOf(payload.sub, payload, options);
    request.caller = caller;
    request.log = reply.log = request.log.child({ userId: caller.userId, tenantId: caller.tenantId });
  };
}

/** The tenant of the verified token, for the request metrics; null when there is none. */
export function tenantOfRequest({ caller }: FastifyRequest): string | null {
  return caller?.tenantId?.toLowerCase() ?? null;
}

/** The tenant whose data the caller may read: that of the token, never one the request names. */
export function readingTenant({ caller }: FastifyRequest): string {
  if (caller === null) throw unauthorized("A bearer token is required", "Bearer");
  if (caller.isPlatformAdmin) throw forbidden("The platform-admin role has no access to a tenant's data");
  const { tenantId, hasTenantRole } = caller;
  if (tenantId === null || !isUuid(tenantId)) throw forbidden("The token does not belong to a tenant");
  if (!hasTenantRole) throw forbidden("The trader or tenant-admin role is required");
  return tenantId.toLowerCase();
}

/** preValidation hook: a caller without rights gets 403 before the query or the path is looked at. */
export const requireReader: RequestHook = (request) =>
  new Promise((resolve) => {
    readingTenant(request);
    resolve();
  });
