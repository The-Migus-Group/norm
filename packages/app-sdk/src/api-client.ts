export interface AccessTokenRequest {
  forceRefresh?: boolean;
}

export type AccessTokenProvider = (
  options?: AccessTokenRequest,
) => Promise<string | null>;

export interface ApiRequestOptions extends Omit<
  RequestInit,
  "body" | "method"
> {
  body?: unknown;
  auth?: "auto" | "none" | "required";
}

export interface ApiProblem {
  error: string;
  message?: string;
  status: number;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(problem: ApiProblem) {
    super(problem.message ?? problem.error);
    this.name = "ApiClientError";
    this.status = problem.status;
    this.code = problem.error;
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  getAccessToken?: AccessTokenProvider | undefined;
  getDpopProof?: (
    method: string,
    url: string,
    accessToken: string,
  ) => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly getAccessToken?: AccessTokenProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly getDpopProof?: ApiClientOptions["getDpopProof"];

  hasDpopProof(): boolean {
    return this.getDpopProof !== undefined;
  }

  buildDpopProof(
    method: string,
    url: string,
    accessToken: string,
  ): Promise<string> {
    return this.getDpopProof!(method, url, accessToken);
  }

  constructor(options: ApiClientOptions) {
    const url = new URL(options.baseUrl);
    if (
      url.protocol !== "https:" &&
      url.hostname !== "localhost" &&
      url.hostname !== "127.0.0.1"
    ) {
      throw new TypeError("The API base URL must use HTTPS");
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new TypeError(
        "The API base URL must not contain credentials, a query, or a fragment",
      );
    }
    this.baseUrl = url.href.replace(/\/+$/, "");
    this.getAccessToken = options.getAccessToken;
    this.getDpopProof = options.getDpopProof;
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  get<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    return this.request<T>("GET", path, options);
  }

  post<T>(
    path: string,
    body?: unknown,
    options: ApiRequestOptions = {},
  ): Promise<T> {
    return this.request<T>("POST", path, { ...options, body });
  }

  patch<T>(
    path: string,
    body?: unknown,
    options: ApiRequestOptions = {},
  ): Promise<T> {
    return this.request<T>("PATCH", path, { ...options, body });
  }

  put<T>(
    path: string,
    body?: unknown,
    options: ApiRequestOptions = {},
  ): Promise<T> {
    return this.request<T>("PUT", path, { ...options, body });
  }

  delete<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    return this.request<T>("DELETE", path, options);
  }

  private async request<T>(
    method: string,
    path: string,
    options: ApiRequestOptions,
  ): Promise<T> {
    if (!path.startsWith("/"))
      throw new TypeError("API paths must be origin-relative");
    const { body, auth = "auto", ...requestOptions } = options;
    const accessToken = auth === "none"
      ? null
      : await this.getAccessToken?.();
    assertAuthorizationAvailable(accessToken, auth);
    const headers = new Headers(options.headers);
    headers.set("Accept", "application/json");
    const requestUrl = `${this.baseUrl}${path}`;
    if (accessToken) {
      await setAuthorizationHeaders(
        this, method, requestUrl, accessToken, headers,
      );
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");

    let response = await this.fetchImpl(requestUrl, {
      ...requestOptions,
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    response = await this.retryWithFreshToken(
      {
        method,
        requestUrl,
        headers,
        options,
        requestOptions,
      },
      accessToken,
      response,
    );

    if (!response.ok) {
      await throwApiProblem(response);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  private async retryWithFreshToken<T extends Response>(
    request: ApiRetryContext,
    accessToken: string | null | undefined,
    response: T,
  ): Promise<Response> {
    const { method, requestUrl, headers } = request;
    const staleMembership = response.status === 401 &&
      await responseHasError(response, "stale_membership_version");
    if (
      !(
        response.status === 401 &&
        accessToken &&
        this.getAccessToken &&
        (method === "GET" || staleMembership)
      )
    ) {
      return response;
    }
    const refreshedToken = await this.getAccessToken!({ forceRefresh: true });
    if (!refreshedToken) return response;
    await setAuthorizationHeaders(
      this, method, requestUrl, refreshedToken, headers,
    );
    const { body } = request.options;
    return await this.fetchImpl(requestUrl, {
      ...request.requestOptions,
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
}

interface ApiRetryContext {
  method: string;
  requestUrl: string;
  headers: Headers;
  options: ApiRequestOptions;
  requestOptions: Omit<ApiRequestOptions, "body" | "auth">;
}

function assertAuthorizationAvailable(
  accessToken: string | null | undefined,
  auth: ApiRequestOptions["auth"],
): void {
  if (accessToken || auth !== "required") return;
  throw new ApiClientError({
    error: "unauthorized",
    message: "Sign-in required",
    status: 401,
  });
}

async function setAuthorizationHeaders(
  client: ApiClient,
  method: string,
  requestUrl: string,
  token: string,
  headers: Headers,
): Promise<void> {
  if (client.hasDpopProof()) {
    headers.set("Authorization", `DPoP ${token}`);
    headers.set("DPoP", await client.buildDpopProof(method, requestUrl, token));
  } else {
    headers.set("Authorization", `Bearer ${token}`);
  }
}

async function responseHasError(response: Response, code: string): Promise<boolean> {
  try {
    const payload = await response.clone().json() as { error?: unknown };
    return payload.error === code;
  } catch {
    return false;
  }
}

async function throwApiProblem(response: Response): Promise<never> {
  let payload: Partial<ApiProblem> = {};
  try {
    payload = (await response.json()) as Partial<ApiProblem>;
  } catch {
    // The status still identifies an explicit API failure.
  }
  throw new ApiClientError({
    error: payload.error ?? "request_failed",
    ...(payload.message ? { message: payload.message } : {}),
    status: response.status,
  });
}
