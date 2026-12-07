import { ALWAYS_PRIVILEGES } from "../../common/types";
import { child, children, text, xmlEscape } from "../../common/xml";
import { fetchPropNodes } from "./props";

import type { VsPrivilege, VsRole } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

const MAX_ROLE_NAME = 80;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const PRIV_ID = /^[A-Za-z0-9_.-]{1,200}$/;

/** AuthorizationRole elements of the `roleList` value. A role without a numeric id is skipped. */
export function parseRoles(val: XmlNode | undefined): VsRole[] {
  if (!val) return [];
  const out: VsRole[] = [];
  for (const r of children(val, "AuthorizationRole")) {
    const id = Number(text(r, "roleId")?.trim());
    if (!Number.isInteger(id)) continue;
    const info = child(r, "info");
    out.push({
      id,
      name: text(r, "name") ?? "",
      summary: (info && text(info, "summary")) ?? "",
      system: id < 0 || text(r, "system")?.trim() === "true",
      privileges: children(r, "privilege")
        .map((p) => p.text.trim())
        .filter((p) => p !== ""),
    });
  }
  return out;
}

/** AuthorizationPrivilege elements of the `privilegeList` value; the group is privGroupName, else the prefix before the first dot. */
export function parsePrivileges(val: XmlNode | undefined): VsPrivilege[] {
  if (!val) return [];
  const out: VsPrivilege[] = [];
  for (const p of children(val, "AuthorizationPrivilege")) {
    const id = text(p, "privId")?.trim();
    if (!id) continue;
    const group = text(p, "privGroupName")?.trim() || id.split(".")[0] || id;
    out.push({ id, group, name: text(p, "name")?.trim() || id });
  }
  return out;
}

export async function readRoles(s: VimCaller): Promise<VsRole[]> {
  const sc = await s.serviceContent();
  const got = await fetchPropNodes(s, "AuthorizationManager", sc.authorizationManager, ["roleList"]);
  return parseRoles(got.get("roleList"));
}

export async function readPrivilegeCatalog(s: VimCaller): Promise<VsPrivilege[]> {
  const sc = await s.serviceContent();
  const got = await fetchPropNodes(s, "AuthorizationManager", sc.authorizationManager, ["privilegeList"]);
  return parsePrivileges(got.get("privilegeList"));
}

/** Trimmed role name, or an error in French without accents. */
export function checkRoleName(name: unknown): string {
  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_ROLE_NAME || CONTROL.test(name)) {
    throw new Error("nom de role invalide, 1 a 80 caracteres");
  }
  return name.trim();
}

/** Distinct, well-formed privilege ids with the always-granted ones added, checked against the catalog. */
export function checkPrivIds(ids: unknown, catalog: readonly VsPrivilege[]): string[] {
  if (!Array.isArray(ids) || ids.length > 10000) throw new Error("liste de privileges invalide");
  const known = new Set(catalog.map((p) => p.id));
  const out = new Set<string>(ALWAYS_PRIVILEGES);
  for (const id of ids) {
    if (typeof id !== "string" || !PRIV_ID.test(id)) throw new Error("privilege invalide");
    if (!known.has(id)) throw new Error(`privilege inconnu : ${id}`);
    out.add(id);
  }
  return [...out].sort();
}

const privXml = (ids: string[]): string => ids.map((p) => `<privIds>${xmlEscape(p)}</privIds>`).join("");

export const addRoleBody = (am: string, name: string, ids: string[]): string =>
  `<AddAuthorizationRole><_this type="AuthorizationManager">${xmlEscape(am)}</_this><name>${xmlEscape(name)}</name>${privXml(ids)}</AddAuthorizationRole>`;

export const updateRoleBody = (am: string, roleId: number, name: string, ids: string[]): string =>
  `<UpdateAuthorizationRole><_this type="AuthorizationManager">${xmlEscape(am)}</_this><roleId>${roleId}</roleId><newName>${xmlEscape(name)}</newName>${privXml(ids)}</UpdateAuthorizationRole>`;

export const removeRoleBody = (am: string, roleId: number): string =>
  `<RemoveAuthorizationRole><_this type="AuthorizationManager">${xmlEscape(am)}</_this><roleId>${roleId}</roleId><failIfUsed>true</failIfUsed></RemoveAuthorizationRole>`;
