export interface InternalIdentity {
  id: string;
  email: string;
  name: string;
  externalId: string | null;
  active: boolean;
}

export class InternalIdentityConflictError extends Error {
  constructor() {
    super("Internal identity request conflicted with an existing identity");
    this.name = "InternalIdentityConflictError";
  }
}

export async function callIdentityInternal<T = InternalIdentity>(
  input: {
    issuer: string;
    secret?: string;
    fetcher?: Fetcher;
    method: "GET" | "POST" | "PATCH" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
  },
): Promise<T> {
  if (!input.secret || input.secret.length < 32) {
    throw new Error("Internal identity secret is unavailable");
  }
  const body = input.body ? JSON.stringify(input.body) : "";
  const issuedAt = String(Date.now());
  const signature = await signInternalRequest(
    input.method,
    input.path,
    issuedAt,
    await sha256Base64Url(body),
    input.secret,
  );
  const url = new URL(input.path, input.issuer);
  const init: RequestInit = {
    method: input.method,
    headers: {
      "Content-Type": "application/json",
      "X-Norm-Internal-Timestamp": issuedAt,
      "X-Norm-Internal-Signature": signature,
      Accept: "application/json",
    },
    ...(body ? { body } : {}),
  };
  const response = input.fetcher
    ? await input.fetcher.fetch(new Request(url, init))
    : await globalThis.fetch(url, init);
  if (response.status === 409) throw new InternalIdentityConflictError();
  if (!response.ok) {
    throw new Error(`Internal identity request failed: ${response.status}`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export async function signInternalRequest(
  method: string,
  path: string,
  issuedAt: string,
  bodyDigest: string,
  secret: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(
      `${issuedAt}\n${method.toUpperCase()}\n${path}\n${bodyDigest}`,
    ),
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

export async function sha256Base64Url(value: string): Promise<string> {
  return bytesToBase64Url(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(value),
      ),
    ),
  );
}

function bytesToBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function constantTimeSecretEqual(
  left: string,
  right: string,
): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
