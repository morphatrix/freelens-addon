import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { isAclPath, isGroupId, isRoleId, isTokenName, isUserId } from "../../../common/admin/access";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import {
  aclEntryIsSelf,
  aclRows,
  aclSelfWarning,
  dateFromExpire,
  expireFromDate,
  expireToSend,
  groupHasSelf,
  groupsToSend,
  isSelfPrincipal,
  roleUsedBySelf,
  SELF_REASON,
} from "../../admin-view";
import { cell, Field, FormShell, LoadView, notifyError, splitList, useLoad } from "./access-shared";
import { TokenSecretDialog } from "./token-secret-dialog";

import type { AclEntry, CreatedToken, PveGroup, PveRole, PveToken, PveUser } from "../../../common/admin/access";
import type { AdminTabProps } from "./admin-page";

const { Button, Checkbox, Input, Select } = Renderer.Component;

type Sub = "users" | "groups" | "roles" | "tokens" | "acl";
const SUBS: [Sub, string][] = [
  ["users", "Utilisateurs"],
  ["groups", "Groupes"],
  ["roles", "Rôles"],
  ["tokens", "Jetons"],
  ["acl", "Permissions (ACL)"],
];

type P = AdminTabProps;

/** Asks, then runs; a failure is shown as a notification. */
function confirmThen(message: string, run: () => Promise<void>, done: () => void): void {
  Renderer.Component.ConfirmDialog.open({
    message,
    labelOk: "Supprimer",
    labelCancel: "Annuler",
    ok: async () => {
      try {
        await run();
        done();
      } catch (e) {
        notifyError(e);
      }
    },
  });
}

function UserForm({ p, user, onClose, onSaved }: { p: P; user?: PveUser; onClose: () => void; onSaved: () => void }) {
  const [userid, setUserid] = useState(user?.userid ?? "");
  const [enable, setEnable] = useState(user?.enable ?? true);
  const [email, setEmail] = useState(user?.email ?? "");
  const [comment, setComment] = useState(user?.comment ?? "");
  const initialGroups = (user?.groups ?? []).join(",");
  const [groups, setGroups] = useState(initialGroups);
  const initialExpire = dateFromExpire(user?.expire);
  const [expire, setExpire] = useState(initialExpire);
  const exp = expireFromDate(expire);
  const sent = expireToSend(initialExpire, expire, user === undefined);
  const sentGroups = groupsToSend(initialGroups, groups, user === undefined);
  const self = user !== undefined && isSelfPrincipal(p.hostTokenId, user.userid);
  const problem = !isUserId(userid)
    ? "Identifiant invalide (nom@realm)."
    : exp !== undefined && Number.isNaN(exp)
      ? "Expiration invalide (aaaa-mm-jj)."
      : splitList(groups).some((g) => !isGroupId(g))
        ? "Groupe invalide."
        : null;
  return (
    <FormShell
      title={user ? `Utilisateur ${user.userid}` : "Nouvel utilisateur"}
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(
          IPC_ADMIN.accessUserSave,
          p.hostId,
          {
            userid,
            enable,
            // Only when the field changed: the stored epoch is never rebuilt from the date.
            ...(sent !== undefined ? { expire: sent } : {}),
            email,
            comment,
            ...(sentGroups !== undefined ? { groups: sentGroups } : {}),
          },
          user === undefined,
        );
        onSaved();
      }}
    >
      <Field label="Identifiant (nom@realm)">
        <Input value={userid} disabled={user !== undefined} onChange={setUserid} />
      </Field>
      <Checkbox label="Actif" value={enable} disabled={self} onChange={setEnable} />
      {self && <div style={{ color: "var(--textColorSecondary)" }}>{SELF_REASON}</div>}
      <Field label="E-mail">
        <Input value={email} onChange={setEmail} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
      <Field label="Groupes (séparés par des virgules)">
        <Input value={groups} disabled={self} onChange={setGroups} />
      </Field>
      <Field label="Expiration (aaaa-mm-jj, vide : jamais)">
        <Input value={expire} disabled={self} onChange={setExpire} />
      </Field>
    </FormShell>
  );
}

function UsersView({ p }: { p: P }) {
  const { load, reload } = useLoad<PveUser[]>(() => p.ipc.invoke(IPC_ADMIN.accessUsers, p.hostId), [p.hostId]);
  const [form, setForm] = useState<{ key: number; user?: PveUser } | null>(null);
  return (
    <LoadView load={load}>
      {(users) => (
        <>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Utilisateur</th>
                <th style={cell}>Actif</th>
                <th style={cell}>Groupes</th>
                <th style={cell}>Commentaire</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const self = isSelfPrincipal(p.hostTokenId, u.userid);
                return (
                  <tr key={`user:${u.userid}`}>
                    <td style={cell}>{u.userid}</td>
                    <td style={cell}>{u.enable ? "Oui" : "Non"}</td>
                    <td style={cell}>{u.groups.join(", ") || "-"}</td>
                    <td style={cell}>{u.comment ?? "-"}</td>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>
                      <Button outlined label="Modifier" onClick={() => setForm({ key: Date.now(), user: u })} />{" "}
                      <Button
                        accent
                        label="Supprimer"
                        disabled={self}
                        tooltip={self ? SELF_REASON : undefined}
                        onClick={() =>
                          confirmThen(
                            `Supprimer l'utilisateur ${u.userid} ?`,
                            () => p.ipc.invoke(IPC_ADMIN.accessUserDelete, p.hostId, u.userid),
                            reload,
                          )
                        }
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div style={{ marginTop: 12 }}>
            <Button primary label="Ajouter" onClick={() => setForm({ key: Date.now() })} />
          </div>
          {form && (
            <UserForm
              key={`user-form:${form.key}`}
              p={p}
              {...(form.user ? { user: form.user } : {})}
              onClose={() => setForm(null)}
              onSaved={() => {
                setForm(null);
                reload();
              }}
            />
          )}
        </>
      )}
    </LoadView>
  );
}

function GroupForm({
  p,
  group,
  onClose,
  onSaved,
}: {
  p: P;
  group?: PveGroup;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [id, setId] = useState(group?.groupid ?? "");
  const [comment, setComment] = useState(group?.comment ?? "");
  return (
    <FormShell
      title={group ? `Groupe ${group.groupid}` : "Nouveau groupe"}
      problem={isGroupId(id) ? null : "Identifiant de groupe invalide."}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(IPC_ADMIN.accessGroupSave, p.hostId, id, comment, group === undefined);
        onSaved();
      }}
    >
      <Field label="Identifiant">
        <Input value={id} disabled={group !== undefined} onChange={setId} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
    </FormShell>
  );
}

function GroupsView({ p }: { p: P }) {
  const { load, reload } = useLoad<PveGroup[]>(() => p.ipc.invoke(IPC_ADMIN.accessGroups, p.hostId), [p.hostId]);
  const [form, setForm] = useState<{ key: number; group?: PveGroup } | null>(null);
  return (
    <LoadView load={load}>
      {(groups) => (
        <>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Groupe</th>
                <th style={cell}>Membres</th>
                <th style={cell}>Commentaire</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={`group:${g.groupid}`}>
                  <td style={cell}>{g.groupid}</td>
                  <td style={cell}>{g.members.join(", ") || "-"}</td>
                  <td style={cell}>{g.comment ?? "-"}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    <Button outlined label="Modifier" onClick={() => setForm({ key: Date.now(), group: g })} />{" "}
                    <Button
                      accent
                      label="Supprimer"
                      disabled={groupHasSelf(p.hostTokenId, g.members)}
                      tooltip={groupHasSelf(p.hostTokenId, g.members) ? SELF_REASON : undefined}
                      onClick={() =>
                        confirmThen(
                          `Supprimer le groupe ${g.groupid} ?`,
                          () => p.ipc.invoke(IPC_ADMIN.accessGroupDelete, p.hostId, g.groupid),
                          reload,
                        )
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 12 }}>
            <Button primary label="Ajouter" onClick={() => setForm({ key: Date.now() })} />
          </div>
          {form && (
            <GroupForm
              key={`group-form:${form.key}`}
              p={p}
              {...(form.group ? { group: form.group } : {})}
              onClose={() => setForm(null)}
              onSaved={() => {
                setForm(null);
                reload();
              }}
            />
          )}
        </>
      )}
    </LoadView>
  );
}

function RoleForm({
  p,
  role,
  privileges,
  onClose,
  onSaved,
}: {
  p: P;
  role?: PveRole;
  privileges: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [id, setId] = useState(role?.roleid ?? "");
  const [privs, setPrivs] = useState<string[]>(role?.privs ?? []);
  const toggle = (x: string, on: boolean) => setPrivs((cur) => (on ? [...cur, x] : cur.filter((y) => y !== x)));
  return (
    <FormShell
      title={role ? `Rôle ${role.roleid}` : "Nouveau rôle"}
      problem={isRoleId(id) ? null : "Identifiant de rôle invalide."}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(IPC_ADMIN.accessRoleSave, p.hostId, id, privs);
        onSaved();
      }}
    >
      <Field label="Identifiant">
        <Input value={id} disabled={role !== undefined} onChange={setId} />
      </Field>
      <div style={{ maxHeight: 280, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2 }}>
        {privileges.map((x) => (
          <Checkbox key={`priv:${x}`} label={x} value={privs.includes(x)} onChange={(on) => toggle(x, on)} />
        ))}
      </div>
    </FormShell>
  );
}

function RolesView({ p }: { p: P }) {
  const { load, reload } = useLoad<{
    roles: PveRole[];
    privileges: string[];
    acl: AclEntry[];
    groups: PveGroup[];
  }>(async () => {
    const [roles, privileges, acl, groups] = await Promise.all([
      p.ipc.invoke(IPC_ADMIN.accessRoles, p.hostId),
      p.ipc.invoke(IPC_ADMIN.accessPrivileges, p.hostId),
      p.ipc.invoke(IPC_ADMIN.accessAcl, p.hostId),
      p.ipc.invoke(IPC_ADMIN.accessGroups, p.hostId),
    ]);
    return { roles, privileges, acl, groups };
  }, [p.hostId]);
  const [form, setForm] = useState<{ key: number; role?: PveRole } | null>(null);
  return (
    <LoadView load={load}>
      {({ roles, privileges, acl, groups }) => (
        <>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Rôle</th>
                <th style={cell}>Privilèges</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {roles.map((r) => {
                const used = roleUsedBySelf(p.hostTokenId, r.roleid, acl, groups);
                const reason = r.special ? "Rôle prédéfini" : used ? SELF_REASON : undefined;
                return (
                  <tr key={`role:${r.roleid}`}>
                    <td style={cell}>{r.roleid}</td>
                    <td style={{ ...cell, wordBreak: "break-word" }}>{r.privs.join(", ") || "-"}</td>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>
                      <Button
                        outlined
                        label="Modifier"
                        disabled={reason !== undefined}
                        tooltip={reason}
                        onClick={() => setForm({ key: Date.now(), role: r })}
                      />{" "}
                      <Button
                        accent
                        label="Supprimer"
                        disabled={reason !== undefined}
                        tooltip={reason}
                        onClick={() =>
                          confirmThen(
                            `Supprimer le rôle ${r.roleid} ?`,
                            () => p.ipc.invoke(IPC_ADMIN.accessRoleDelete, p.hostId, r.roleid),
                            reload,
                          )
                        }
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div style={{ marginTop: 12 }}>
            <Button primary label="Ajouter" onClick={() => setForm({ key: Date.now() })} />
          </div>
          {form && (
            <RoleForm
              key={`role-form:${form.key}`}
              p={p}
              {...(form.role ? { role: form.role } : {})}
              privileges={privileges}
              onClose={() => setForm(null)}
              onSaved={() => {
                setForm(null);
                reload();
              }}
            />
          )}
        </>
      )}
    </LoadView>
  );
}

function TokenForm({
  p,
  userid,
  onClose,
  onCreated,
}: {
  p: P;
  userid: string;
  onClose: () => void;
  onCreated: (t: CreatedToken) => void;
}) {
  const [name, setName] = useState("");
  const [comment, setComment] = useState("");
  const [privsep, setPrivsep] = useState(true);
  const [expire, setExpire] = useState("");
  const exp = expireFromDate(expire);
  const problem = !isTokenName(name)
    ? "Nom de jeton invalide."
    : exp !== undefined && Number.isNaN(exp)
      ? "Expiration invalide (aaaa-mm-jj)."
      : null;
  return (
    <FormShell
      title={`Nouveau jeton de ${userid}`}
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        const t: CreatedToken = await p.ipc.invoke(IPC_ADMIN.accessTokenCreate, p.hostId, userid, name, {
          privsep,
          ...(comment !== "" ? { comment } : {}),
          ...(exp !== undefined ? { expire: exp } : {}),
        });
        onCreated(t);
      }}
    >
      <Field label="Nom">
        <Input value={name} onChange={setName} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
      <Checkbox label="Séparation des privilèges" value={privsep} onChange={setPrivsep} />
      <Field label="Expiration (aaaa-mm-jj, vide : jamais)">
        <Input value={expire} onChange={setExpire} />
      </Field>
    </FormShell>
  );
}

function TokensView({ p }: { p: P }) {
  const users = useLoad<PveUser[]>(() => p.ipc.invoke(IPC_ADMIN.accessUsers, p.hostId), [p.hostId]);
  const hostUser = p.hostTokenId.split("!")[0] ?? "";
  const [picked, setPicked] = useState<string | null>(null);
  const userid = picked ?? hostUser;
  const tokens = useLoad<PveToken[]>(
    () => (userid === "" ? Promise.resolve([]) : p.ipc.invoke(IPC_ADMIN.accessTokens, p.hostId, userid)),
    [p.hostId, userid],
  );
  const [form, setForm] = useState<number | null>(null);
  // Held in state only for the lifetime of the dialog; cleared on close.
  const [created, setCreated] = useState<CreatedToken | null>(null);
  return (
    <div>
      <LoadView load={users.load}>
        {(list) => (
          <Field label="Utilisateur">
            <Select
              value={userid}
              options={list.map((u) => ({ value: u.userid, label: u.userid }))}
              onChange={(o) => o && setPicked(o.value)}
            />
          </Field>
        )}
      </LoadView>
      <div style={{ marginTop: 12 }}>
        <LoadView load={tokens.load}>
          {(list) => (
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={cell}>Jeton</th>
                  <th style={cell}>Séparation</th>
                  <th style={cell}>Expiration</th>
                  <th style={cell}>Commentaire</th>
                  <th style={cell} />
                </tr>
              </thead>
              <tbody>
                {list.map((t) => {
                  const full = `${userid}!${t.tokenid}`;
                  const self = isSelfPrincipal(p.hostTokenId, full) && full === p.hostTokenId;
                  return (
                    <tr key={`token:${full}`}>
                      <td style={cell}>{full}</td>
                      <td style={cell}>{t.privsep ? "Oui" : "Non"}</td>
                      <td style={cell}>{t.expire ? dateFromExpire(t.expire) : "jamais"}</td>
                      <td style={cell}>{t.comment ?? "-"}</td>
                      <td style={cell}>
                        <Button
                          accent
                          label="Supprimer"
                          disabled={self}
                          tooltip={self ? SELF_REASON : undefined}
                          onClick={() =>
                            confirmThen(
                              `Supprimer le jeton ${full} ?`,
                              () => p.ipc.invoke(IPC_ADMIN.accessTokenDelete, p.hostId, userid, t.tokenid),
                              tokens.reload,
                            )
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </LoadView>
      </div>
      <div style={{ marginTop: 12 }}>
        <Button primary label="Créer un jeton" disabled={userid === ""} onClick={() => setForm(Date.now())} />
      </div>
      {form !== null && (
        <TokenForm
          key={`token-form:${form}`}
          p={p}
          userid={userid}
          onClose={() => setForm(null)}
          onCreated={(t) => {
            setForm(null);
            setCreated(t);
            tokens.reload();
          }}
        />
      )}
      {created && (
        <TokenSecretDialog
          key={`token-secret:${created.fullTokenid}`}
          token={created}
          onClose={() => setCreated(null)}
        />
      )}
    </div>
  );
}

function AclForm({ p, onClose, onSaved }: { p: P; onClose: () => void; onSaved: () => void }) {
  const roles = useLoad<PveRole[]>(() => p.ipc.invoke(IPC_ADMIN.accessRoles, p.hostId), [p.hostId]);
  const [path, setPath] = useState("/");
  const [kind, setKind] = useState<"user" | "group" | "token">("user");
  const [who, setWho] = useState("");
  const [role, setRole] = useState("");
  const [propagate, setPropagate] = useState(true);
  const groupsLoad = useLoad<PveGroup[]>(() => p.ipc.invoke(IPC_ADMIN.accessGroups, p.hostId), [p.hostId]);
  const selfWarning = aclSelfWarning(
    p.hostTokenId,
    kind,
    who,
    groupsLoad.load.status === "ok" ? groupsLoad.load.data : [],
  );
  const problem = !isAclPath(path)
    ? "Chemin invalide."
    : who.trim() === ""
      ? "Bénéficiaire requis."
      : role === ""
        ? "Rôle requis."
        : kind === "group" && groupsLoad.load.status === "loading"
          ? "Vérification du groupe en cours."
          : kind === "group" && groupsLoad.load.status === "error"
            ? "Groupes illisibles : vérification impossible."
            : null;
  return (
    <FormShell
      title="Nouvelle permission"
      problem={problem}
      onClose={onClose}
      {...(selfWarning !== null
        ? {
            confirm: (run: () => void, cancel: () => void) =>
              Renderer.Component.ConfirmDialog.open({
                message: selfWarning,
                labelOk: "Ajouter la permission",
                labelCancel: "Annuler",
                ok: run,
                cancel,
              }),
          }
        : {})}
      onSubmit={async () => {
        await p.ipc.invoke(IPC_ADMIN.accessAclSet, p.hostId, {
          path,
          roles: [role],
          ...(kind === "user" ? { users: [who.trim()] } : {}),
          ...(kind === "group" ? { groups: [who.trim()] } : {}),
          ...(kind === "token" ? { tokens: [who.trim()] } : {}),
          propagate,
          delete: false,
        });
        onSaved();
      }}
    >
      <Field label="Chemin">
        <Input value={path} onChange={setPath} />
      </Field>
      <Field label="Type">
        <Select
          value={kind}
          options={[
            { value: "user", label: "Utilisateur" },
            { value: "group", label: "Groupe" },
            { value: "token", label: "Jeton" },
          ]}
          onChange={(o) => o && setKind(o.value as "user" | "group" | "token")}
        />
      </Field>
      <Field label="Bénéficiaire">
        <Input value={who} onChange={setWho} />
      </Field>
      <Field label="Rôle">
        <Select
          value={role}
          options={(roles.load.status === "ok" ? roles.load.data : []).map((r) => ({
            value: r.roleid,
            label: r.roleid,
          }))}
          onChange={(o) => o && setRole(o.value)}
        />
      </Field>
      <Checkbox label="Propager" value={propagate} onChange={setPropagate} />
    </FormShell>
  );
}

function AclView({ p }: { p: P }) {
  const { load, reload } = useLoad<{ acl: AclEntry[]; groups: PveGroup[] }>(async () => {
    const [acl, groups] = await Promise.all([
      p.ipc.invoke(IPC_ADMIN.accessAcl, p.hostId),
      p.ipc.invoke(IPC_ADMIN.accessGroups, p.hostId),
    ]);
    return { acl, groups };
  }, [p.hostId]);
  const [form, setForm] = useState<number | null>(null);
  return (
    <LoadView load={load}>
      {({ acl, groups }) => {
        const rows = aclRows(acl);
        return (
          <>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={cell}>Chemin</th>
                  <th style={cell}>Bénéficiaire</th>
                  <th style={cell}>Rôle</th>
                  <th style={cell}>Propagation</th>
                  <th style={cell} />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const e = acl.find(
                    (x) =>
                      x.path === r.path &&
                      x.roleid === r.role &&
                      (x.type === "group" ? `@${x.ugid}` : x.ugid) === r.principal,
                  );
                  const self = e !== undefined && aclEntryIsSelf(p.hostTokenId, e, groups);
                  return (
                    <tr key={`acl:${r.path}:${r.principal}:${r.role}:${i}`}>
                      <td style={cell}>{r.path}</td>
                      <td style={cell}>{r.principal}</td>
                      <td style={cell}>{r.role}</td>
                      <td style={cell}>{r.propagate ? "Oui" : "Non"}</td>
                      <td style={cell}>
                        <Button
                          accent
                          label="Supprimer"
                          disabled={e === undefined || self}
                          tooltip={self ? SELF_REASON : undefined}
                          onClick={() =>
                            e &&
                            confirmThen(
                              `Supprimer la permission ${e.roleid} de ${r.principal} sur ${e.path} ?`,
                              () =>
                                p.ipc.invoke(IPC_ADMIN.accessAclSet, p.hostId, {
                                  path: e.path,
                                  roles: [e.roleid],
                                  ...(e.type === "user" ? { users: [e.ugid] } : {}),
                                  ...(e.type === "group" ? { groups: [e.ugid] } : {}),
                                  ...(e.type === "token" ? { tokens: [e.ugid] } : {}),
                                  propagate: e.propagate,
                                  delete: true,
                                }),
                              reload,
                            )
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={{ marginTop: 12 }}>
              <Button primary label="Ajouter" onClick={() => setForm(Date.now())} />
            </div>
            {form !== null && (
              <AclForm
                key={`acl-form:${form}`}
                p={p}
                onClose={() => setForm(null)}
                onSaved={() => {
                  setForm(null);
                  reload();
                }}
              />
            )}
          </>
        );
      }}
    </LoadView>
  );
}

/** Access management: users, groups, roles, tokens and ACL. */
export function AccessTab(p: P) {
  const [sub, setSub] = useState<Sub>("users");
  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        {SUBS.map(([k, label]) => (
          <Button
            key={`access-sub:${k}`}
            primary={sub === k}
            outlined={!(sub === k)}
            label={label}
            onClick={() => setSub(k)}
          />
        ))}
      </div>
      <div key={`${p.hostId}:${sub}`}>
        {sub === "users" && <UsersView p={p} />}
        {sub === "groups" && <GroupsView p={p} />}
        {sub === "roles" && <RolesView p={p} />}
        {sub === "tokens" && <TokensView p={p} />}
        {sub === "acl" && <AclView p={p} />}
      </div>
    </div>
  );
}
