import { SignJWT, generateKeyPair } from "jose";
import type { AuthOptions } from "../../src/web/auth.js";
import { ACME } from "./fakes.js";

export interface TokenOptions {
  /** The `organization` claim as it stands; null leaves it out. Default: a trader of ACME. */
  organization?: unknown;
  realmRoles?: string[];
  issuer?: string;
  audience?: string;
  subject?: string | null;
  /** Seconds from now; null leaves `exp` out. */
  expiresIn?: number | null;
}

export const memberOf = (tenantId: string, ...groups: string[]): Record<string, unknown> => ({ [tenantId]: { groups } });

/** A key pair of the test run: tokens are signed and verified for real, only the fetch of the keys is left out. */
export async function createIdentity() {
  const [trusted, stranger] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
  const auth: AuthOptions = {
    issuer: "https://identity.test/realms/chance",
    audience: "chance",
    getKey: () => Promise.resolve(trusted.publicKey),
    rolesClaim: "realm_access.roles",
    tenantClaim: "organization",
  };

  const signWith = (key: typeof trusted.privateKey) => (options: TokenOptions = {}) => {
    const { organization = memberOf(ACME, "/trader"), realmRoles = [], subject = "user-1", expiresIn = 300 } = options;
    const claims = { realm_access: { roles: realmRoles }, ...(organization === null ? {} : { organization }) };
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(options.issuer ?? auth.issuer)
      .setAudience(options.audience ?? auth.audience);
    if (subject !== null) jwt.setSubject(subject);
    if (expiresIn !== null) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + expiresIn);
    return jwt.sign(key);
  };

  return { auth, sign: signWith(trusted.privateKey), signAsStranger: signWith(stranger.privateKey) };
}
