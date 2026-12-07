import { moRefType } from "../../common/inventory";
import { ALWAYS_PRIVILEGES } from "../../common/types";
import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";
import { fetchPropNodes } from "./props";

import type { VsPermission, VsPrivilege, VsRole } from "../../common/types";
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

const MAX_PRINCIPAL = 256;
const NAME_BATCH = 200;

/** Principal as typed (DOMAIN\\name or name@domain), kept as is: vCenter resolves it. */
export function checkPrincipal(p: unknown): string {
  if (typeof p !== "string" || p.trim() === "" || p.length > MAX_PRINCIPAL || CONTROL.test(p)) {
    throw new Error("utilisateur ou groupe invalide, 1 a 256 caracteres");
  }
  return p;
}

/** Object the permission applies to: a MoRef of a known type. */
export function checkEntity(id: unknown): { id: string; type: string } {
  const type = typeof id === "string" ? moRefType(id) : undefined;
  if (typeof id !== "string" || type === undefined) throw new Error("identifiant d objet invalide");
  return { id, type };
}

/** Permission elements of a response; entityName is filled later. A permission without a numeric role is skipped. */
export function parsePermissions(nodes: XmlNode[]): VsPermission[] {
  const out: VsPermission[] = [];
  for (const n of nodes) {
    const ent = child(n, "entity");
    const principal = text(n, "principal")?.trim();
    const roleId = Number(text(n, "roleId")?.trim());
    if (!ent || !ent.text.trim() || !principal || !Number.isInteger(roleId)) continue;
    const id = ent.text.trim();
    out.push({
      entity: id,
      entityName: id,
      principal,
      group: text(n, "group")?.trim() === "true",
      roleId,
      propagate: text(n, "propagate")?.trim() === "true",
    });
  }
  return out;
}

/** Names of the objects, read by batches; an object that cannot be read keeps its id as name. */
export async function readNames(s: VimCaller, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const typed = [...new Set(ids)].flatMap((id) => {
    const type = moRefType(id);
    return type === undefined ? [] : [{ id, type }];
  });
  for (let i = 0; i < typed.length; i += NAME_BATCH) {
    const batch = typed.slice(i, i + NAME_BATCH);
    const types = [...new Set(batch.map((b) => b.type))];
    const spec =
      `<specSet>${types.map((t) => propSet(t, ["name"])).join("")}` +
      batch
        .map(
          (b) => `<objectSet><obj type="${xmlEscape(b.type)}">${xmlEscape(b.id)}</obj><skip>false</skip></objectSet>`,
        )
        .join("") +
      `</specSet>`;
    try {
      for (const o of await retrieveAll(s, spec)) {
        const id = child(o, "obj")?.text.trim();
        const name = children(o, "propSet")
          .map((ps) => (text(ps, "name") === "name" ? child(ps, "val")?.text : undefined))
          .find((v) => v !== undefined);
        if (id && name) out.set(id, name);
      }
    } catch {
      // A name that cannot be read is shown as its id.
    }
  }
  return out;
}

async function withNames(s: VimCaller, perms: VsPermission[]): Promise<VsPermission[]> {
  const names = await readNames(
    s,
    perms.map((p) => p.entity),
  );
  return perms.map((p) => ({ ...p, entityName: names.get(p.entity) ?? p.entity }));
}

export async function readAllPermissions(s: VimCaller): Promise<VsPermission[]> {
  const am = (await s.serviceContent()).authorizationManager;
  const resp = await s.call(
    `<RetrieveAllPermissions><_this type="AuthorizationManager">${xmlEscape(am)}</_this></RetrieveAllPermissions>`,
  );
  return withNames(s, parsePermissions(children(resp, "returnval")));
}

/** Permissions on the object; with inherited, those of its parents too, flagged `inherited`. */
export async function readEntityPermissions(
  s: VimCaller,
  entity: { id: string; type: string },
  inherited: boolean,
): Promise<VsPermission[]> {
  const am = (await s.serviceContent()).authorizationManager;
  const resp = await s.call(
    `<RetrieveEntityPermissions><_this type="AuthorizationManager">${xmlEscape(am)}</_this>` +
      `<entity type="${xmlEscape(entity.type)}">${xmlEscape(entity.id)}</entity><inherited>${inherited}</inherited></RetrieveEntityPermissions>`,
  );
  const perms = parsePermissions(children(resp, "returnval")).map((p) =>
    p.entity === entity.id ? p : { ...p, inherited: true },
  );
  return withNames(s, perms);
}

export const setPermissionBody = (
  am: string,
  entity: { id: string; type: string },
  principal: string,
  group: boolean,
  roleId: number,
  propagate: boolean,
): string =>
  `<SetEntityPermissions><_this type="AuthorizationManager">${xmlEscape(am)}</_this>` +
  `<entity type="${xmlEscape(entity.type)}">${xmlEscape(entity.id)}</entity>` +
  `<permission><principal>${xmlEscape(principal)}</principal><group>${group}</group><roleId>${roleId}</roleId><propagate>${propagate}</propagate></permission></SetEntityPermissions>`;

export const removePermissionBody = (
  am: string,
  entity: { id: string; type: string },
  principal: string,
  group: boolean,
): string =>
  `<RemoveEntityPermission><_this type="AuthorizationManager">${xmlEscape(am)}</_this>` +
  `<entity type="${xmlEscape(entity.type)}">${xmlEscape(entity.id)}</entity>` +
  `<user>${xmlEscape(principal)}</user><isGroup>${group}</isGroup></RemoveEntityPermission>`;
