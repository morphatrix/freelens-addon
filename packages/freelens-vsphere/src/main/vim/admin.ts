import { maskLicenseKeys, moRefType } from "../../common/inventory";
import { ALWAYS_PRIVILEGES, isEvalLicense } from "../../common/types";
import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";
import { fetchPropNodes } from "./props";

import type { VsAlarm, VsLicense, VsLicenses, VsPermission, VsPrivilege, VsRole } from "../../common/types";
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

/** Distinct, well-formed privilege ids with the always-granted ones added, checked against the catalog and the ids the role already holds. */
export function checkPrivIds(ids: unknown, catalog: readonly VsPrivilege[], held: readonly string[] = []): string[] {
  if (!Array.isArray(ids) || ids.length > 10000) throw new Error("liste de privileges invalide");
  const known = new Set([...catalog.map((p) => p.id), ...held]);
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
export async function readNames(
  s: VimCaller,
  ids: readonly string[],
  path = "name",
  typeOf: (id: string) => string | undefined = moRefType,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const typed = [...new Set(ids)].flatMap((id) => {
    const type = typeOf(id);
    return type === undefined ? [] : [{ id, type }];
  });
  for (let i = 0; i < typed.length; i += NAME_BATCH) {
    const batch = typed.slice(i, i + NAME_BATCH);
    const read = async (part: { id: string; type: string }[]): Promise<void> => {
      const types = [...new Set(part.map((b) => b.type))];
      const spec =
        `<specSet>${types.map((t) => propSet(t, [path])).join("")}` +
        part
          .map(
            (b) => `<objectSet><obj type="${xmlEscape(b.type)}">${xmlEscape(b.id)}</obj><skip>false</skip></objectSet>`,
          )
          .join("") +
        `</specSet>`;
      for (const o of await retrieveAll(s, spec)) {
        const id = child(o, "obj")?.text.trim();
        const name = children(o, "propSet")
          .map((ps) => (text(ps, "name") === path ? child(ps, "val")?.text : undefined))
          .find((v) => v !== undefined);
        if (id && name) out.set(id, name);
      }
    };
    try {
      await read(batch);
    } catch {
      // A fault (often one deleted object) fails the whole batch: retry one by one, only the faulty one loses its name.
      for (const b of batch) {
        try {
          await read([b]);
        } catch {
          // A name that cannot be read is shown as its id.
        }
      }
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

const STATUS_RANK: Record<string, number> = { red: 0, yellow: 1, gray: 2 };
const ALARM_REF = /^alarm-\d+$/;
const KEY_TAIL = 5;

/** AlarmState elements; green states are not alarms, a state without alarm or entity is skipped. */
export function parseAlarmStates(val: XmlNode | undefined): VsAlarm[] {
  if (!val) return [];
  const out: VsAlarm[] = [];
  for (const a of children(val, "AlarmState")) {
    const status = text(a, "overallStatus")?.trim();
    const alarm = text(a, "alarm")?.trim();
    const entity = text(a, "entity")?.trim();
    const key = text(a, "key")?.trim();
    if (!key || !alarm || !entity || !ALARM_REF.test(alarm) || moRefType(entity) === undefined) continue;
    if (status !== "red" && status !== "yellow" && status !== "gray") continue;
    out.push({
      key,
      alarm,
      alarmName: alarm,
      entity,
      entityName: entity,
      status,
      time: text(a, "time")?.trim() ?? "",
      acknowledged: text(a, "acknowledged")?.trim() === "true",
    });
  }
  return out;
}

/** Red first, then yellow, then gray; newest first inside a status. */
export function sortAlarms(list: VsAlarm[]): VsAlarm[] {
  return [...list].sort(
    (a, b) =>
      (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || (a.time < b.time ? 1 : a.time > b.time ? -1 : 0),
  );
}

/** Alarms triggered on the vCenter and its descendants, with alarm and object names read in batches. */
export async function readTriggeredAlarms(s: VimCaller): Promise<VsAlarm[]> {
  const root = (await s.serviceContent()).rootFolder;
  const got = await fetchPropNodes(s, "Folder", root, ["triggeredAlarmState"]);
  const raw = parseAlarmStates(got.get("triggeredAlarmState"));
  if (raw.length === 0) return [];
  const [alarmNames, entityNames] = await Promise.all([
    readNames(
      s,
      raw.map((a) => a.alarm),
      "info.name",
      (id) => (ALARM_REF.test(id) ? "Alarm" : undefined),
    ),
    readNames(
      s,
      raw.map((a) => a.entity),
    ),
  ]);
  return sortAlarms(
    raw.map((a) => ({
      ...a,
      alarmName: alarmNames.get(a.alarm) ?? a.alarm,
      entityName: entityNames.get(a.entity) ?? a.entity,
    })),
  );
}

/** A triggered alarm reference sent by the renderer: alarm id and the object it is triggered on. */
export function checkAlarmRef(
  alarm: unknown,
  entity: unknown,
): { alarm: string; entity: { id: string; type: string } } {
  if (typeof alarm !== "string" || !ALARM_REF.test(alarm)) throw new Error("identifiant d alarme invalide");
  return { alarm, entity: checkEntity(entity) };
}

export const acknowledgeAlarmBody = (am: string, alarm: string, entity: { id: string; type: string }): string =>
  `<AcknowledgeAlarm><_this type="AlarmManager">${xmlEscape(am)}</_this><alarm type="Alarm">${xmlEscape(alarm)}</alarm>` +
  `<entity type="${xmlEscape(entity.type)}">${xmlEscape(entity.id)}</entity></AcknowledgeAlarm>`;

export const resetAlarmBody = (am: string, alarm: string, entity: { id: string; type: string }): string =>
  `<SetAlarmStatus><_this type="AlarmManager">${xmlEscape(am)}</_this><alarm type="Alarm">${xmlEscape(alarm)}</alarm>` +
  `<entity type="${xmlEscape(entity.type)}">${xmlEscape(entity.id)}</entity><status>green</status></SetAlarmStatus>`;

const kvValue = (props: XmlNode[], key: string): string | undefined =>
  props
    .filter((p) => text(p, "key")?.trim() === key)
    .map((p) => child(p, "value")?.text.trim())
    .find((v) => v !== undefined && v !== "");

/** Key reduced to its last characters; the full key is never kept. */
export const maskKey = (key: string): string => key.trim().slice(-KEY_TAIL);

/** LicenseManagerLicenseInfo elements; the license key is cut to keyTail here, before anything leaves main. */
export function parseLicenses(val: XmlNode | undefined): VsLicense[] {
  if (!val) return [];
  const out: VsLicense[] = [];
  for (const l of children(val, "LicenseManagerLicenseInfo")) {
    const total = Number(text(l, "total")?.trim());
    const used = Number(text(l, "used")?.trim());
    const costUnit = text(l, "costUnit")?.trim();
    const expires = kvValue(children(l, "properties"), "expirationDate");
    out.push({
      name: maskLicenseKeys(text(l, "name")?.trim() ?? ""),
      edition: maskLicenseKeys(text(l, "editionKey")?.trim() ?? ""),
      keyTail: maskKey(text(l, "licenseKey") ?? ""),
      total: Number.isFinite(total) ? total : 0,
      ...(text(l, "used")?.trim() && Number.isFinite(used) ? { used } : {}),
      ...(costUnit ? { costUnit } : {}),
      ...(expires ? { expires } : {}),
    });
  }
  return out;
}

/** Hours left of the evaluation: expirationHours, else expirationMinutes rounded up to an hour. */
export function parseEvaluationHours(val: XmlNode | undefined): number | undefined {
  if (!val) return undefined;
  const props = children(val, "properties");
  const hours = Number(kvValue(props, "expirationHours"));
  if (kvValue(props, "expirationHours") !== undefined && Number.isFinite(hours)) return Math.max(0, hours);
  const mins = Number(kvValue(props, "expirationMinutes"));
  return kvValue(props, "expirationMinutes") !== undefined && Number.isFinite(mins)
    ? Math.max(0, Math.ceil(mins / 60))
    : undefined;
}

/** Expiration of the evaluation: expirationDate when present, else now plus the hours left. */
export function parseEvaluationExpiry(val: XmlNode | undefined, now: number): string | undefined {
  if (!val) return undefined;
  const date = kvValue(children(val, "properties"), "expirationDate");
  if (date && Number.isFinite(Date.parse(date))) return date;
  const hours = parseEvaluationHours(val);
  return hours === undefined ? undefined : new Date(now + hours * 3_600_000).toISOString();
}

export async function readLicenses(s: VimCaller, now: number = Date.now()): Promise<VsLicenses> {
  const lm = (await s.serviceContent()).licenseManager;
  if (!lm) throw new Error("gestionnaire de licences indisponible");
  const got = await fetchPropNodes(s, "LicenseManager", lm, ["licenses", "evaluation"]);
  const evaluationHours = parseEvaluationHours(got.get("evaluation"));
  const expiry = parseEvaluationExpiry(got.get("evaluation"), now);
  const licenses = parseLicenses(got.get("licenses")).map((l) =>
    isEvalLicense(l) && !l.expires && expiry ? { ...l, expires: expiry } : l,
  );
  return {
    licenses,
    ...(evaluationHours !== undefined ? { evaluationHours } : {}),
  };
}

/** Overall status of the vCenter: the one of its root folder. */
export async function readRootStatus(s: VimCaller): Promise<string> {
  const root = (await s.serviceContent()).rootFolder;
  const got = await fetchPropNodes(s, "Folder", root, ["overallStatus"]);
  return got.get("overallStatus")?.text.trim() || "gray";
}
