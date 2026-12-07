import { PERMISSION_PRIVILEGE } from "./types";

import type { VsRole } from "./types";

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

/** Same account, whatever the notation (DOMAIN\name or name@domain), compared on name and domain, case-insensitive. */
export function sameAccount(a: string, b: string): boolean {
  const x = principalParts(a);
  const y = principalParts(b);
  return x.name === y.name && sameDomain(x.domain, y.domain);
}

/** The role keeps the right to change permissions: Admin (-1) always does, others by their privilege list. */
export const canModifyPermissions = (role: Pick<VsRole, "id" | "privileges"> | undefined): boolean =>
  role !== undefined && (role.id === -1 || role.privileges.includes(PERMISSION_PRIVILEGE));

/**
 * The change takes from the connected user (the host's configured username) the right to change permissions on
 * the object: their own direct permission there carries it, and the new role (undefined: removal) does not.
 * Only the direct principal is compared: membership of the user in a group cannot be known from here, so a
 * change on a group that contains the user is not detected.
 */
export function losesOwnAccess(
  self: string | undefined,
  principal: string,
  group: boolean,
  current: Pick<VsRole, "id" | "privileges"> | undefined,
  next: Pick<VsRole, "id" | "privileges"> | undefined,
): boolean {
  if (self === undefined || group || !sameAccount(self, principal)) return false;
  return canModifyPermissions(current) && !canModifyPermissions(next);
}
