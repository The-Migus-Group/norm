import {
  requestToResourceInput,
  verifyAccessTokenRequest,
  type DpopReplayStore,
} from "better-auth/oauth2";
import type { JWTPayload } from "jose";
import { parseMembershipRoles } from "./role-utils.js";

export interface VerifiedIdentity {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  sid?: string;
  client_id?: string;
  scope?: string;
  cnf?: {
    jkt?: string;
  };
  membershipId?: string | null;
  membershipStatus?: string;
  membershipVersion?: number;
  roles?: string[];
  authorizationSessionId?: string;
}

export type TokenVerifier = (
  authorization: string | undefined,
  request?: Request,
) => Promise<VerifiedIdentity>;

export interface TokenVerificationOptions {
  issuer: string;
  audience: string;
  jwksUrl?: string;
  /** Identity Worker binding; required when jwksUrl lives in the same zone. */
  idpFetcher?: Fetcher;
  /** Issuer path publishing the JWKS; defaults to /api/auth/jwks. */
  jwksPath?: string;
  database: D1Database;
}

export interface ApplicationSessionOptions {
  issuer: string;
  audience: string;
  database: D1Database;
  browserIdleSeconds: number;
  browserMaxSeconds: number;
}

interface MembershipRow {
  id: string;
  status: string;
  rolesJson: string;
  version: number;
}

export interface MembershipSnapshot {
  membershipId: string | null;
  status: string;
  version: number;
  roles: string[];
}

export function createTokenVerifier(
  options: TokenVerificationOptions,
): TokenVerifier {
  const jwksPath = options.jwksPath ?? "/api/auth/jwks";
  const jwksUrl = options.jwksUrl ?? new URL(jwksPath, options.issuer).href;
  // A Workers public fetch back into its own zone fails at the edge before
  // reaching the issuer Worker, so the keys travel over the identity service
  // binding when one is present. The function source is stable-cached with
  // the same TTL and kid-miss refetch rules as a URL source.
  const jwksFetch = options.idpFetcher
    ? async (): Promise<{ keys: JsonWebKey[] } | undefined> => {
        const response = await options.idpFetcher!.fetch(
          new URL(jwksPath, options.issuer).href,
          { headers: { Accept: "application/json" } },
        );
        if (!response.ok) throw new Error(`JWKS fetch failed with ${response.status}`);
        return await response.json() as { keys: JsonWebKey[] };
      }
    : undefined;
  const verifyOptions = {
    issuer: options.issuer,
    audience: options.audience,
    algorithms: ["ES256"] as string[],
    typ: "at+jwt",
  };
  const dpopVerification = {
    proofMaxAgeSeconds: 300,
    signingAlgorithms: ["ES256"],
    replayStore: createD1ReplayStore(options.database),
  } as const;
  return async (authorization, request) => {
    if (!request) throw new AuthenticationError();
    try {
      const headers = new Headers(request.headers);
      if (authorization) headers.set("Authorization", authorization);
      const resourceRequest = requestToResourceInput(new Request(request.url, {
        method: request.method,
        headers,
      }));
      const payload = await verifyAccessTokenRequest(resourceRequest, {
        verifyOptions,
        ...(jwksFetch
          ? { jwksFetch, jwksCacheKey: options }
          : { jwksUrl }),
        requiredScopes: ["openid"],
        dpop: dpopVerification,
      });
      return verifiedIdentity(payload);
    } catch (error) {
      console.error("token_verification_rejected", {
        outcome: "failure",
        route: "/v1/*",
        reason: error instanceof Error
          ? `${error.name}: ${error.message}`
          : "unknown",
      });
      throw new AuthenticationError();
    }
  };
}

export async function establishApplicationSession(
  options: ApplicationSessionOptions,
  identity: VerifiedIdentity,
): Promise<VerifiedIdentity> {
  const dpopJkt = identity.cnf?.jkt;
  if (!identity.sid || !dpopJkt) throw new AuthenticationError();
  const snapshot = await readMembershipSnapshot(
    options.database,
    options.issuer,
    identity.sub,
  );
  if (
    identity.membershipId !== snapshot.membershipId ||
    identity.membershipStatus !== snapshot.status ||
    identity.membershipVersion !== snapshot.version
  ) {
    throw new StaleMembershipVersionError();
  }
  const now = new Date();
  const initialExpiresAt = Math.min(
    now.getTime() + options.browserIdleSeconds * 1000,
    now.getTime() + options.browserMaxSeconds * 1000,
  );
  await options.database.prepare(
    `INSERT INTO app_session (
       id, issuer, subject, idpSessionId, dpopJkt, membershipVersion,
       startedAt, lastActivityAt, expiresAt, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(issuer, subject, idpSessionId, dpopJkt) DO NOTHING`,
  ).bind(
    crypto.randomUUID(),
    options.audience,
    identity.sub,
    identity.sid,
    dpopJkt,
    snapshot.version,
    now.toISOString(),
    now.toISOString(),
    new Date(initialExpiresAt).toISOString(),
    now.toISOString(),
  ).run();
  const session = await options.database.prepare(
    `SELECT id, startedAt, lastActivityAt, expiresAt, membershipVersion,
       revokedAt
     FROM app_session
     WHERE issuer = ? AND subject = ? AND idpSessionId = ? AND dpopJkt = ?`,
  ).bind(
    options.audience,
    identity.sub,
    identity.sid,
    dpopJkt,
  ).first<{
    id: string;
    startedAt: string;
    lastActivityAt: string;
    expiresAt: string;
    membershipVersion: number;
    revokedAt: string | null;
  }>();
  if (!session || session.revokedAt) {
    console.error("application_session_rejected", {
      outcome: "failure",
      route: "/v1/*",
      reason: session ? "revoked" : "not_found",
    });
    throw new AuthenticationError();
  }
  const startedAtMs = Date.parse(session.startedAt);
  const lastActivityMs = Date.parse(session.lastActivityAt);
  const sessionExpired =
    Date.parse(session.expiresAt) <= now.getTime() ||
    startedAtMs + options.browserMaxSeconds * 1000 <= now.getTime() ||
    lastActivityMs + options.browserIdleSeconds * 1000 <= now.getTime();
  if (sessionExpired) {
    // A returning browser whose IdP session is still live and whose DPoP key
    // persists re-lands on the same unique key as its idle/max-expired
    // application session. That lifetime already ended the old session, so
    // restart it here instead of locking the identity out of this browser
    // until the dead row is removed by hand. Revocation stays fail-closed.
    const restart = await options.database.prepare(
      `UPDATE app_session
       SET membershipVersion = ?, startedAt = ?, lastActivityAt = ?, expiresAt = ?
       WHERE id = ? AND revokedAt IS NULL`,
    ).bind(
      snapshot.version,
      now.toISOString(),
      now.toISOString(),
      new Date(initialExpiresAt).toISOString(),
      session.id,
    ).run();
    if (restart.meta.changes !== 1) {
      // A concurrent revocation won the race and the guarded write did
      // nothing; fail this request closed so the next one sees the revoke.
      console.error("application_session_rejected", {
        outcome: "failure",
        route: "/v1/*",
        reason: "restart_conflict",
      });
      throw new AuthenticationError();
    }
  } else {
    const expiresAt = Math.min(
      startedAtMs + options.browserMaxSeconds * 1000,
      now.getTime() + options.browserIdleSeconds * 1000,
    );
    await options.database.prepare(
      `UPDATE app_session
       SET membershipVersion = ?, lastActivityAt = ?, expiresAt = ?
       WHERE id = ?`,
    ).bind(
      snapshot.version,
      now.toISOString(),
      new Date(expiresAt).toISOString(),
      session.id,
    ).run();
  }
  return {
    ...identity,
    authorizationSessionId: session.id,
    membershipId: snapshot.membershipId,
    membershipStatus: snapshot.status,
    membershipVersion: snapshot.version,
    roles: snapshot.roles,
  };
}

export async function establishApplicationSessionForPath(
  options: ApplicationSessionOptions,
  identity: VerifiedIdentity,
  path: string,
): Promise<VerifiedIdentity> {
  if (path !== "/v1/account/logout") {
    return establishApplicationSession(options, identity);
  }
  const dpopJkt = identity.cnf?.jkt;
  if (!identity.sid || !dpopJkt) throw new AuthenticationError();
  const session = await options.database.prepare(
    `SELECT id
     FROM app_session
     WHERE issuer = ? AND subject = ? AND idpSessionId = ? AND dpopJkt = ?`,
  ).bind(
    options.audience,
    identity.sub,
    identity.sid,
    dpopJkt,
  ).first<{ id: string }>();
  if (!session) throw new AuthenticationError();
  return {
    ...identity,
    authorizationSessionId: session.id,
  };
}

export function createD1ReplayStore(database: D1Database): DpopReplayStore {
  return {
    async reserve({ key, expiresAt }: { key: string; expiresAt: Date }) {
      const result = await database.prepare(
        `INSERT INTO dpop_replay (key, expiresAt)
         VALUES (?, ?)
         ON CONFLICT(key) DO NOTHING`,
      ).bind(key, expiresAt.toISOString()).run();
      return result.meta.changes === 1;
    },
  };
}

function verifiedIdentity(payload: JWTPayload): VerifiedIdentity {
  if (
    typeof payload.sub !== "string" ||
    payload.sub.length === 0 ||
    typeof payload.membership_status !== "string" ||
    (payload.email !== undefined &&
      payload.email_verified !== true) ||
    (payload.membership_id !== null &&
      typeof payload.membership_id !== "string") ||
    !Number.isSafeInteger(payload.membership_version) ||
    !Array.isArray(payload.roles) ||
    !payload.roles.every((role: unknown) => typeof role === "string")
  ) {
    throw new AuthenticationError();
  }
  const cnf = payload.cnf && typeof payload.cnf === "object" &&
    !Array.isArray(payload.cnf)
    ? payload.cnf as { jkt?: unknown }
    : undefined;
  return {
    sub: payload.sub,
    ...(typeof payload.email === "string"
      ? { email: payload.email, emailVerified: true }
      : {}),
    ...(typeof payload.name === "string" ? { name: payload.name } : {}),
    ...(typeof payload.sid === "string" ? { sid: payload.sid } : {}),
    ...(typeof payload.client_id === "string" ? { client_id: payload.client_id } : {}),
    ...(typeof payload.scope === "string" ? { scope: payload.scope } : {}),
    membershipId: payload.membership_id as string | null,
    membershipStatus: payload.membership_status,
    membershipVersion: payload.membership_version as number,
    roles: payload.roles as string[],
    ...(cnf && typeof cnf.jkt === "string" ? { cnf: { jkt: cnf.jkt } } : {}),
  };
}

export async function readMembershipSnapshot(
  database: D1Database,
  issuer: string,
  subject: string,
): Promise<MembershipSnapshot> {
  const membership = await database.prepare(
    `SELECT id, status, rolesJson, version
     FROM membership
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, subject).first<MembershipRow>();
  if (membership?.status === "active") {
    return membershipSnapshot(membership);
  }
  if (membership && membership.status !== "expired") {
    return membershipSnapshot(membership);
  }
  const application = await database.prepare(
    `SELECT id
     FROM membership_application
     WHERE issuer = ? AND subject = ? AND status = 'pending'`,
  ).bind(issuer, subject).first<{ id: string }>();
  if (application) {
    return {
      membershipId: application.id,
      status: "pending",
      version: 0,
      roles: [],
    };
  }
  return membershipSnapshot(membership);
}

function membershipSnapshot(membership: MembershipRow | null): MembershipSnapshot {
  if (!membership) {
    return {
      membershipId: null,
      status: "none",
      version: 0,
      roles: [],
    };
  }
  return {
    membershipId: membership.id,
    status: membership.status,
    version: membership.version,
    roles: parseRoles(membership.rolesJson),
  };
}

function parseRoles(value: string): string[] {
  return parseMembershipRoles(value);
}

export class AuthenticationError extends Error {
  constructor() {
    super("A valid DPoP access token is required");
    this.name = "AuthenticationError";
  }
}

export class StaleMembershipVersionError extends AuthenticationError {
  constructor() {
    super();
    this.message = "The access token membership snapshot does not match current state";
    this.name = "StaleMembershipVersionError";
  }
}
