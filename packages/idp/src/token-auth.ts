import { decodeBasicCredentials, encodeBasicCredentials } from "better-auth/oauth2";

const MAX_TOKEN_BODY = 16_384;
const TOKEN_CREDENTIAL_FIELDS = ["client_id", "client_secret"] as const;

export class TokenRequestError extends Error {
  readonly oauthError = "invalid_request";
}

export function invalidRequest(): Response {
  return Response.json({ error: "invalid_request" }, {
    status: 400,
    headers: {
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
    },
  });
}

export async function readTokenForm(request: Pick<Request, "headers" | "body">): Promise<URLSearchParams> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") throw new TokenRequestError();

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_TOKEN_BODY) throw new TokenRequestError();
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new URLSearchParams(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_TOKEN_BODY) throw new TokenRequestError();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function canonicalizeClientAuthentication(request: Request): Promise<{
  request: Request;
  form: URLSearchParams;
  clientId: string | null;
  clientSecret: string | null;
}> {
  const form = await readTokenForm(request.clone());
  for (const field of TOKEN_CREDENTIAL_FIELDS) {
    const values = form.getAll(field).filter((value) => value.length > 0);
    if (values.length > 1) throw new TokenRequestError();
  }

  const authorization = request.headers.get("authorization");
  const postSecret = form.get("client_secret") ?? "";
  const postClientId = form.get("client_id") ?? "";

  if (authorization) {
    let parsed: ReturnType<typeof decodeBasicCredentials>;
    try {
      parsed = decodeBasicCredentials(authorization);
    } catch {
      throw new TokenRequestError();
    }
    if (postSecret || (postClientId && postClientId !== parsed.clientId)) throw new TokenRequestError();
    return { request, form, clientId: parsed.clientId, clientSecret: parsed.clientSecret };
  }

  if (postSecret) {
    if (!postClientId) throw new TokenRequestError();
    const headers = new Headers(request.headers);
    headers.set("Authorization", encodeBasicCredentials(postClientId, postSecret));
    form.delete("client_secret");
    const canonical = new Request(request.url, {
      method: request.method,
      headers,
      body: form.toString(),
    });
    return { request: canonical, form, clientId: postClientId, clientSecret: postSecret };
  }

  return { request, form, clientId: postClientId || null, clientSecret: null };
}
