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
  auth?: "auto" | "none";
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
    const headers = new Headers(options.headers);
    headers.set("Accept", "application/json");
    const requestUrl = `${this.baseUrl}${path}`;
    if (accessToken) {
      if (this.getDpopProof) {
        headers.set("Authorization", `DPoP ${accessToken}`);
        headers.set(
          "DPoP",
          await this.getDpopProof(method, requestUrl, accessToken),
        );
      } else {
        headers.set("Authorization", `Bearer ${accessToken}`);
      }
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");

    let response = await this.fetchImpl(requestUrl, {
      ...requestOptions,
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    const staleMembership = response.status === 401 &&
      await responseHasError(response, "stale_membership_version");
    if (
      response.status === 401 &&
      accessToken &&
      this.getAccessToken &&
      (method === "GET" || staleMembership)
    ) {
      const refreshedToken = await this.getAccessToken({ forceRefresh: true });
      if (refreshedToken) {
        if (this.getDpopProof) {
          headers.set("Authorization", `DPoP ${refreshedToken}`);
          headers.set(
            "DPoP",
            await this.getDpopProof(method, requestUrl, refreshedToken),
          );
        } else {
          headers.set("Authorization", `Bearer ${refreshedToken}`);
        }
        response = await this.fetchImpl(requestUrl, {
          ...requestOptions,
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      }
    }

    if (!response.ok) {
      await throwApiProblem(response);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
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
