import type { AclEntry } from "../common/admin/access";

/**
 * True for the user of the host token and for the token itself: removing or disabling them would
 * cut the access of this connection. Main enforces it; this only disables the buttons.
 */
export function isSelfPrincipal(hostTokenId: string, ugid: string): boolean {
  if (hostTokenId === "" || ugid === "") return false;
  const user = hostTokenId.split("!")[0] ?? "";
  return ugid === hostTokenId || ugid === user;
}

export interface AclRow {
  path: string;
  principal: string;
  role: string;
  propagate: boolean;
}

/** Rows of the ACL table, sorted by path then principal then role. */
export function aclRows(acl: AclEntry[]): AclRow[] {
  return acl
    .map((e) => ({
      path: e.path,
      principal: e.type === "group" ? `@${e.ugid}` : e.ugid,
      role: e.roleid,
      propagate: e.propagate,
    }))
    .sort(
      (a, b) => a.path.localeCompare(b.path) || a.principal.localeCompare(b.principal) || a.role.localeCompare(b.role),
    );
}

export const SELF_REASON = "Utilisé par cette connexion";

/** Expiry of a form field (yyyy-mm-dd, empty = never) as an epoch, or NaN when malformed. */
export function expireFromDate(s: string): number | undefined {
  if (s.trim() === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.trim())) return Number.NaN;
  const t = Date.parse(`${s.trim()}T23:59:59Z`);
  return Number.isNaN(t) ? Number.NaN : Math.floor(t / 1000);
}

export const dateFromExpire = (e: number | undefined): string =>
  e === undefined ? "" : new Date(e * 1000).toISOString().slice(0, 10);
