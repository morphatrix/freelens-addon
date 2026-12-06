import type { AclEntry, PveGroup } from "../common/admin/access";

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

const userOf = (hostTokenId: string): string => hostTokenId.split("!")[0] ?? "";

/** True when the group contains the user of the connection. */
export function groupHasSelf(hostTokenId: string, members: string[]): boolean {
  const u = userOf(hostTokenId);
  return u !== "" && members.includes(u);
}

/** True when the ACL entry grants rights to the connection: its user, its token or a group of the user. */
export function aclEntryIsSelf(hostTokenId: string, e: AclEntry, groups: PveGroup[]): boolean {
  if (e.type === "group") {
    const g = groups.find((x) => x.groupid === e.ugid);
    return g !== undefined && groupHasSelf(hostTokenId, g.members);
  }
  return isSelfPrincipal(hostTokenId, e.ugid);
}

/** True when a role is granted to the connection by at least one ACL entry. */
export function roleUsedBySelf(hostTokenId: string, roleid: string, acl: AclEntry[], groups: PveGroup[]): boolean {
  return acl.some((e) => e.roleid === roleid && aclEntryIsSelf(hostTokenId, e, groups));
}

/**
 * The expire to send on a user save: nothing when the date field was not touched, so that the
 * stored epoch is never rewritten from the date; 0 clears it on an edit.
 */
export function expireToSend(initial: string, current: string, isNew: boolean): number | undefined {
  if (current === initial) return undefined;
  return expireFromDate(current) ?? (isNew ? undefined : 0);
}

/**
 * Warning when an ACL entry targets the connection: an entry on a more specific path replaces the
 * rights inherited for that principal. Null for any other principal.
 */
export function aclSelfWarning(
  hostTokenId: string,
  kind: AclEntry["type"],
  who: string,
  groups: PveGroup[],
): string | null {
  const e: AclEntry = { path: "", type: kind, ugid: who.trim(), roleid: "", propagate: true };
  return aclEntryIsSelf(hostTokenId, e, groups)
    ? "Cette permission s’applique à la connexion : sur ce chemin, elle remplace les droits hérités de la connexion et peut les réduire."
    : null;
}

/** Groups to send on a user save: only when the field changed, and on a create only when not empty. */
export function groupsToSend(initial: string, current: string, isNew: boolean): string[] | undefined {
  const list = current
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
  if (isNew) return list.length > 0 ? list : undefined;
  return current === initial ? undefined : list;
}
