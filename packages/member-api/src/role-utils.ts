export const MEMBERSHIP_ROLE_NAMES = [
  "member",
  "delegate_admin",
  "tenant_admin",
  "delegate_contact",
  "tenant_contact",
] as const;

export type MembershipRole = typeof MEMBERSHIP_ROLE_NAMES[number];

export function isValidMembershipRolesJson(value: string): boolean {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) &&
      parsed.every((role): role is MembershipRole =>
        MEMBERSHIP_ROLE_NAMES.includes(role as MembershipRole));
  } catch {
    return false;
  }
}

export function parseMembershipRoles(value: string): MembershipRole[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.every((role): role is MembershipRole =>
        MEMBERSHIP_ROLE_NAMES.includes(role as MembershipRole))
    ) {
      return [...new Set(parsed)];
    }
  } catch {
    // Fall through to the legacy bracketed format used by older imports.
  }

  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const entries = trimmed.slice(1, -1).split(",");
  const roles = entries
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
    .filter((entry): entry is MembershipRole =>
      MEMBERSHIP_ROLE_NAMES.includes(entry as MembershipRole));
  return [...new Set(roles)];
}
