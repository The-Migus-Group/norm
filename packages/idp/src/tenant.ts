import { ConfigurationError, type Env } from "./env.js";

export interface TenantBrand {
  clientId: string;
  displayName: string;
  emailFromName: string;
  branding?: TenantBranding;
}

export interface TenantBranding {
  palette: {
    primary: string;
    primaryForeground: string;
    accent: string;
    accentForeground: string;
    secondary: string;
    secondaryForeground: string;
    support: string;
    coral: string;
    coralInk: string;
    sand: string;
    background: string;
    foreground: string;
    muted: string;
    border: string;
  };
  fonts: {
    sans: string;
    display: string;
    button: string;
    condensed: string;
  };
  source?: {
    kind: string;
    revision?: string;
    sha256: string;
    url?: string;
    snapshotFile?: string;
  };
}

interface OAuthClientBrandRow {
  clientId: string;
  name: string | null;
  metadata: string | null;
}

interface OAuthClientBrandMetadata {
  displayName?: string;
  emailFromName?: string;
  branding?: TenantBranding;
}

export async function resolveTenantBrand(
  env: Env,
  oauthQuery: string,
): Promise<TenantBrand> {
  return resolveTenantBrandByClientId(env, clientIdFromOauthQuery(oauthQuery));
}

export async function resolveTenantBrandByClientId(
  env: Env,
  clientId: string,
): Promise<TenantBrand> {
  const row = await env.DB.prepare(
    "SELECT clientId, name, metadata FROM oauthClient WHERE clientId = ? AND disabled = 0",
  ).bind(clientId).first<OAuthClientBrandRow>();
  if (!row) throw new ConfigurationError();

  const metadata = parseTenantMetadata(row.metadata);
  const displayName = requireBrandValue(metadata.displayName ?? row.name, "display name");
  const emailFromName = requireBrandValue(
    metadata.emailFromName ?? displayName,
    "email sender name",
  );
  const branding = normalizeBranding(metadata.branding);
  return { clientId: row.clientId, displayName, emailFromName, branding };
}

export function clientIdFromOauthQuery(oauthQuery: string): string {
  const parameters = new URLSearchParams(oauthQuery);
  const values = parameters.getAll("client_id");
  if (values.length !== 1 || !values[0]) throw new ConfigurationError();
  return values[0];
}

function parseTenantMetadata(value: string | null): OAuthClientBrandMetadata {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigurationError();
    }
    const candidate = parsed as Record<string, unknown>;
    return {
      ...(candidate.displayName === undefined
        ? {}
        : { displayName: requireString(candidate.displayName, "displayName") }),
      ...(candidate.emailFromName === undefined
        ? {}
        : { emailFromName: requireString(candidate.emailFromName, "emailFromName") }),
      ...(candidate.branding === undefined
        ? {}
        : { branding: parseBranding(candidate.branding, "branding") }),
    };
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError();
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ConfigurationError();
  }
  return requireBrandValue(value, field);
}

function requireBrandValue(value: string | null | undefined, _field: string): string {
  const normalized = value?.trim();
  if (
    !normalized ||
    normalized.length > 80 ||
    /[\u0000-\u001f\u007f]/u.test(normalized)
  ) throw new ConfigurationError();
  return normalized;
}

function normalizeBranding(value: TenantBranding | undefined): TenantBranding | undefined {
  if (!value) return undefined;
  return parseBranding(value, "branding");
}

function parseBranding(value: unknown, field: string): TenantBranding {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigurationError();
  }
  const candidate = value as Record<string, unknown>;
  const palette = candidate.palette;
  const fonts = candidate.fonts;
  if (!palette || typeof palette !== "object" || Array.isArray(palette)) {
    throw new ConfigurationError();
  }
  if (!fonts || typeof fonts !== "object" || Array.isArray(fonts)) {
    throw new ConfigurationError();
  }
  const paletteRecord = palette as Record<string, unknown>;
  const fontRecord = fonts as Record<string, unknown>;
  const result: TenantBranding = {
    palette: {
      primary: requireHexBrandValue(paletteRecord.primary),
      primaryForeground: requireHexBrandValue(paletteRecord.primaryForeground),
      accent: requireHexBrandValue(paletteRecord.accent),
      accentForeground: requireHexBrandValue(paletteRecord.accentForeground),
      secondary: requireHexBrandValue(paletteRecord.secondary),
      secondaryForeground: requireHexBrandValue(paletteRecord.secondaryForeground),
      support: requireHexBrandValue(paletteRecord.support),
      coral: requireHexBrandValue(paletteRecord.coral),
      coralInk: requireHexBrandValue(paletteRecord.coralInk),
      sand: requireHexBrandValue(paletteRecord.sand),
      background: requireHexBrandValue(paletteRecord.background),
      foreground: requireHexBrandValue(paletteRecord.foreground),
      muted: requireHexBrandValue(paletteRecord.muted),
      border: requireHexBrandValue(paletteRecord.border),
    },
    fonts: {
      sans: requireBrandValue(typeof fontRecord.sans === "string" ? fontRecord.sans : undefined, `${field}.fonts.sans`),
      display: requireBrandValue(typeof fontRecord.display === "string" ? fontRecord.display : undefined, `${field}.fonts.display`),
      button: requireBrandValue(typeof fontRecord.button === "string" ? fontRecord.button : undefined, `${field}.fonts.button`),
      condensed: requireBrandValue(typeof fontRecord.condensed === "string" ? fontRecord.condensed : undefined, `${field}.fonts.condensed`),
    },
  };
  if (candidate.source !== undefined) {
    if (!candidate.source || typeof candidate.source !== "object" || Array.isArray(candidate.source)) {
      throw new ConfigurationError();
    }
    const source = candidate.source as Record<string, unknown>;
    const sha256 = typeof source.sha256 === "string" ? source.sha256 : "";
    if (!/^[0-9a-f]{64}$/iu.test(sha256)) throw new ConfigurationError();
    result.source = {
      kind: requireBrandValue(typeof source.kind === "string" ? source.kind : undefined, `${field}.source.kind`),
      sha256,
      ...(typeof source.revision === "string" ? { revision: requireBrandValue(source.revision, `${field}.source.revision`) } : {}),
      ...(typeof source.url === "string" ? { url: requireBrandValue(source.url, `${field}.source.url`) } : {}),
      ...(typeof source.snapshotFile === "string" ? { snapshotFile: requireBrandValue(source.snapshotFile, `${field}.source.snapshotFile`) } : {}),
    };
  }
  return result;
}

function requireHexBrandValue(value: unknown): string {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/iu.test(value)) {
    throw new ConfigurationError();
  }
  return value.toUpperCase();
}
