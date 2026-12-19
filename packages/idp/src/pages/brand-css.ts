import type { TenantBrand } from "../tenant.js";

export function tenantBrandCss(tenant: TenantBrand): string {
  const palette = tenant.branding?.palette;
  if (!palette) return "";
  return `:root {
  --brand-primary: ${palette.primary};
  --brand-primary-foreground: ${palette.primaryForeground};
  --brand-accent: ${palette.accent};
  --brand-accent-foreground: ${palette.accentForeground};
  --brand-secondary: ${palette.secondary};
  --brand-secondary-foreground: ${palette.secondaryForeground};
  --brand-support: ${palette.support};
  --brand-coral: ${palette.coral};
  --brand-coral-ink: ${palette.coralInk};
  --brand-sand: ${palette.sand};
  --brand-background: ${palette.background};
  --brand-foreground: ${palette.foreground};
  --brand-muted: ${palette.muted};
  --brand-border: ${palette.border};
}
`;
}
