import { PERMISSION_PRIVILEGE, ROLE_PRIVILEGE } from "./types";

import type { VsPermission, VsRole } from "./types";

const SERVICE_ACCOUNT = /^VSPHERE\.LOCAL\\.+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** vCenter solution users: VSPHERE.LOCAL\<service>-<uuid>. */
export const isServiceAccount = (principal: string): boolean => SERVICE_ACCOUNT.test(principal);

/** Name and domain, lowercased, from DOMAIN\name or name@domain; the domain is empty when absent. */
export function principalParts(p: string): { name: string; domain: string } {
  const bs = p.indexOf("\\");
  if (bs > 0) return { name: p.slice(bs + 1).toLowerCase(), domain: p.slice(0, bs).toLowerCase() };
  const at = p.lastIndexOf("@");
  if (at > 0) return { name: p.slice(0, at).toLowerCase(), domain: p.slice(at + 1).toLowerCase() };
  return { name: p.toLowerCase(), domain: "" };
}

/** The two domains name the same one: equal, or one is the NetBIOS (first) label of the other. */
const sameDomain = (a: string, b: string): boolean => a === b || a === b.split(".")[0] || b === a.split(".")[0];

/**
 * Same account, whatever the notation (DOMAIN\\name or name@domain), case-insensitive. Strict: name and domain.
 * Loose (guards): name only, because a UPN suffix and a NetBIOS domain may differ; over-warning is the safe side.
 */
export function sameAccount(a: string, b: string, loose = false): boolean {
  const x = principalParts(a);
  const y = principalParts(b);
  return x.name === y.name && (loose || sameDomain(x.domain, y.domain));
}

/** The role keeps the right to change permissions: Admin (-1) always does, others by their privilege list. */
export const canModifyPermissions = (role: Pick<VsRole, "id" | "privileges"> | undefined): boolean =>
  role !== undefined && (role.id === -1 || role.privileges.includes(PERMISSION_PRIVILEGE));

type RoleLike = Pick<VsRole, "id" | "privileges">;

/** Which warning a permission change needs: the user's own access, or a group the user may belong to. */
export type LockoutRisk = "self" | "group";

/**
 * Fails closed. The change is risky when
 * - the principal is the connected user (configured login or real session account; no known account counts as a match) and the new role
 *   lacks the right to change permissions (removal included), whatever permission exists today: the user's
 *   access may come from a group or a parent, and an explicit permission overrides it;
 * - the user's own propagating permission on the root folder stops propagating;
 * - the principal is a group whose current permission carries the right on the root folder or a datacenter and
 *   the change removes or downgrades it. Membership of the user in the group cannot be known, hence the softer
 *   warning.
 */
export function lockoutRisk(a: {
  /** Accounts of the connected user (configured login, real session account); any match applies the guard. */
  self: string | readonly (string | undefined)[] | undefined;
  principal: string;
  group: boolean;
  entity: string;
  root: string | undefined;
  current: (Pick<VsPermission, "propagate"> & { role: RoleLike | undefined }) | undefined;
  next: RoleLike | undefined;
  nextPropagate?: boolean;
}): LockoutRisk | undefined {
  const weak = !canModifyPermissions(a.next);
  if (!a.group) {
    const selves = [a.self].flat().filter((x): x is string => x !== undefined && x !== "");
    if (selves.length > 0 && !selves.some((x) => sameAccount(x, a.principal, true))) return undefined;
    if (weak) return "self";
    if (a.entity === a.root && a.current?.propagate === true && a.nextPropagate === false) return "self";
    return undefined;
  }
  const top = a.entity === a.root || a.entity.startsWith("datacenter-");
  if (top && weak && canModifyPermissions(a.current?.role)) return "group";
  return undefined;
}

/**
 * The change takes Authorization.ModifyPermissions or Authorization.ModifyRoles away from a role that holds it
 * today: whoever gets administration through this role may lose it.
 */
export const roleLosesAdmin = (cur: Pick<VsRole, "privileges">, nextIds: readonly string[]): boolean =>
  [PERMISSION_PRIVILEGE, ROLE_PRIVILEGE].some((p) => cur.privileges.includes(p) && !nextIds.includes(p));
