import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isServiceAccount, lockoutRisk, sameAccount } from "../../../common/permissions";
import { IPC, PERMISSION_PRIVILEGE } from "../../../common/types";
import { errorMessage, uiError } from "../../format";
import { confirmText } from "../confirm";

import type { LockoutRisk } from "../../../common/permissions";
import type { Privileges, VsPermission, VsRole } from "../../../common/types";
import type { IpcLike, VsphereStore } from "../../store";

const { Button, Notifications } = Renderer.Component;

const PAGE = 200;
const MAX_PRIV_ENTITIES = 500;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const cell = { padding: "2px 8px", textAlign: "left", verticalAlign: "top" } as const;

export const RISK = "Vous risquez de perdre l’accès à ce vCenter";
const RISK_GROUP = "Si vous appartenez à ce groupe, vous risquez de perdre l’accès à ce vCenter";
/** Start of main's refusal, see ipc-admin. */
const LOCKOUT = "perte d acces possible";

export const validPrincipal = (p: string): boolean => p.trim() !== "" && p.length <= 256 && !CONTROL.test(p);

/** Permissions matching the filter on principal, role name or object name; service accounts hidden unless asked. */
export function filterPermissions(
  perms: readonly VsPermission[],
  roleName: (id: number) => string,
  query: string,
  showService: boolean,
): VsPermission[] {
  const q = query.trim().toLowerCase();
  return perms.filter((p) => {
    if (!showService && isServiceAccount(p.principal)) return false;
    if (q === "") return true;
    return (
      p.principal.toLowerCase().includes(q) ||
      p.entityName.toLowerCase().includes(q) ||
      roleName(p.roleId).toLowerCase().includes(q)
    );
  });
}

export interface PermissionsSectionProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
  /** The object whose permissions are shown (parents included); absent: every permission of the vCenter. */
  entity?: { id: string; name: string };
}

type Form = {
  mode: "add" | "edit";
  principal: string;
  group: boolean;
  roleId: number;
  propagate: boolean;
  entity: string;
};

/** Permissions of an object (inherited ones marked) or of the whole vCenter: add, change the role, remove. */
export const PermissionsSection = observer(({ store, ipc, hostId, entity }: PermissionsSectionProps) => {
  const [perms, setPerms] = useState<VsPermission[] | null>(null);
  const [roles, setRoles] = useState<VsRole[]>([]);
  const [root, setRoot] = useState<string | null>(null);
  const [privs, setPrivs] = useState<Privileges>({});
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState("");
  const [showService, setShowService] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const entityId = entity?.id;
  const target = entityId ?? root;

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [list, r, rootId]: [VsPermission[], VsRole[], string] = await Promise.all([
          entityId !== undefined
            ? ipc.invoke(IPC.permissionsOf, hostId, entityId)
            : ipc.invoke(IPC.permissionsAll, hostId),
          ipc.invoke(IPC.rolesList, hostId),
          ipc.invoke(IPC.adminRoot, hostId),
        ]);
        if (!live) return;
        if (!Array.isArray(list) || !Array.isArray(r)) throw new Error("permissions illisibles");
        setPerms(list);
        setRoles(r);
        setRoot(rootId);
        setError(null);
        const ids = [...new Set([rootId, ...(entityId !== undefined ? [entityId] : list.map((p) => p.entity))])].slice(
          0,
          MAX_PRIV_ENTITIES,
        );
        try {
          const got: Privileges = await ipc.invoke(IPC.privileges, hostId, ids);
          if (live) setPrivs(got ?? {});
        } catch {
          // Unknown privileges leave the actions offered; main still refuses what is not granted.
        }
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, entityId, tick]);

  const roleById = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles]);
  const roleName = (id: number): string => roleById.get(id)?.name ?? `rôle ${id}`;
  const rows = useMemo(
    () => filterPermissions(perms ?? [], (id) => roleById.get(id)?.name ?? `rôle ${id}`, query, showService),
    [perms, roleById, query, showService],
  );
  const missingOn = (id: string | null): string | undefined =>
    id !== null && privs[id]?.[PERMISSION_PRIVILEGE] === false ? `droit manquant : ${PERMISSION_PRIVILEGE}` : undefined;

  const self = store.selectedHost?.username;
  const risky = (
    p: { principal: string; group: boolean; entity: string },
    next: VsRole | undefined,
    nextPropagate?: boolean,
  ): LockoutRisk | undefined => {
    const cur = perms?.find(
      (x) => x.entity === p.entity && !x.inherited && x.group === p.group && sameAccount(x.principal, p.principal),
    );
    return lockoutRisk({
      self,
      principal: p.principal,
      group: p.group,
      entity: p.entity,
      root: root ?? undefined,
      current: cur && { propagate: cur.propagate, role: roleById.get(cur.roleId) },
      next,
      ...(nextPropagate === undefined ? {} : { nextPropagate }),
    });
  };
  const riskText = (r: LockoutRisk): string => (r === "group" ? RISK_GROUP : RISK);

  /** Calls main; when main sees a lockout risk the screen missed, asks and retries once with the confirmation. */
  const run = async (what: string, channel: string, args: unknown[], confirmed = false): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    try {
      await ipc.invoke(channel, hostId, ...args, confirmed);
      if (store.selectedHostId !== hostId) return false;
      Notifications.ok(what);
      setForm(null);
      setTick((n) => n + 1);
      return true;
    } catch (e) {
      if (!confirmed && errorMessage(e).includes(LOCKOUT)) {
        confirmText(`${RISK}. Continuer ?`, "Continuer", () => void run(what, channel, args, true));
        return false;
      }
      Notifications.error(uiError(e));
      setTick((n) => n + 1);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const save = () => {
    if (!form || busy || !validPrincipal(form.principal)) return;
    const f = form;
    const args = [f.entity, f.principal, f.group, f.roleId, f.propagate];
    const what = `Permission de ${f.principal.trim()} enregistrée`;
    const risk = risky(f, roleById.get(f.roleId), f.propagate);
    if (risk) {
      confirmText(`${riskText(risk)}. Continuer ?`, "Modifier", () => void run(what, IPC.permissionSet, args, true));
    } else void run(what, IPC.permissionSet, args);
  };

  const remove = (p: VsPermission) => {
    const risk = risky(p, undefined);
    const warn = risk ? `${riskText(risk)}. ` : "";
    confirmText(
      `${warn}Retirer la permission de « ${p.principal} » (${roleName(p.roleId)}) sur « ${p.entityName} » ?`,
      "Retirer",
      () =>
        void run(
          `Permission de ${p.principal} retirée`,
          IPC.permissionRemove,
          [p.entity, p.principal, p.group],
          risk !== undefined,
        ),
    );
  };

  if (error !== null && perms === null) return <div style={{ color: "var(--colorError)" }}>{error}</div>;
  if (perms === null || target === null) return <div>Chargement…</div>;

  const addMissing = missingOn(target);
  const shown = rows.slice(0, limit);
  const hiddenService = perms.filter((p) => isServiceAccount(p.principal)).length;
  const formOk = form !== null && validPrincipal(form.principal) && roleById.has(form.roleId);

  return (
    <div style={{ marginBottom: 16 }}>
      {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
        <strong>
          Permissions ({rows.length}/{perms.length})
        </strong>
        <input
          aria-label="Filtrer les permissions"
          placeholder="Filtrer : compte, rôle, objet"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(PAGE);
          }}
        />
        {hiddenService > 0 && (
          <label>
            <input type="checkbox" checked={showService} onChange={(e) => setShowService(e.target.checked)} /> afficher
            les comptes de service ({hiddenService})
          </label>
        )}
        <Button
          outlined
          label="Ajouter"
          disabled={busy || addMissing !== undefined || roles.length === 0}
          title={addMissing}
          onClick={() =>
            setForm({
              mode: "add",
              principal: "",
              group: false,
              roleId: roles.find((r) => r.id === -2)?.id ?? roles[0]?.id ?? -2,
              propagate: true,
              entity: target,
            })
          }
        />
      </div>
      <table style={{ width: "100%", marginBottom: 12 }} data-testid="permissions-table">
        <thead>
          <tr>
            <th style={cell}>Compte</th>
            <th style={cell}>Type</th>
            <th style={cell}>Rôle</th>
            <th style={cell}>Objet</th>
            <th style={cell}>Propagation</th>
            <th style={cell} />
          </tr>
        </thead>
        <tbody>
          {shown.map((p) => {
            const miss = missingOn(p.entity);
            return (
              <tr key={`${p.entity}|${p.principal}|${p.group}|${p.inherited ? "i" : "d"}`} data-testid="permission-row">
                <td style={cell}>{p.principal}</td>
                <td style={cell}>{p.group ? "groupe" : "utilisateur"}</td>
                <td style={cell}>{roleName(p.roleId)}</td>
                <td style={cell}>{p.inherited ? `hérité de ${p.entityName}` : p.entityName}</td>
                <td style={cell}>{p.propagate ? "oui" : "non"}</td>
                <td style={cell}>
                  {!p.inherited && (
                    <span style={{ display: "inline-flex", gap: 4 }}>
                      <Button
                        outlined
                        label="Modifier"
                        disabled={busy || miss !== undefined}
                        title={miss}
                        onClick={() =>
                          setForm({
                            mode: "edit",
                            principal: p.principal,
                            group: p.group,
                            roleId: p.roleId,
                            propagate: p.propagate,
                            entity: p.entity,
                          })
                        }
                      />
                      <Button
                        accent
                        label="Retirer"
                        disabled={busy || miss !== undefined}
                        title={miss}
                        onClick={() => remove(p)}
                      />
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
          {shown.length === 0 && (
            <tr>
              <td style={cell} colSpan={6}>
                Aucune permission
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {rows.length > shown.length && (
        <Button
          outlined
          label={`Afficher plus (${rows.length - shown.length})`}
          onClick={() => setLimit((n) => n + PAGE)}
        />
      )}
      {form && (
        <form
          aria-label={form.mode === "add" ? "Ajouter une permission" : "Modifier la permission"}
          onSubmit={(e) => {
            e.preventDefault();
            if (formOk) save();
          }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
            Utilisateur ou groupe (DOMAINE\nom ou nom@domaine)
            <input
              value={form.principal}
              maxLength={256}
              readOnly={form.mode === "edit"}
              onChange={(e) => setForm({ ...form, principal: e.target.value })}
            />
          </label>
          {form.principal !== "" && !validPrincipal(form.principal) && (
            <div style={{ color: "var(--colorError)" }}>Utilisateur ou groupe invalide</div>
          )}
          <label style={{ display: "block", marginBottom: 8 }}>
            <input
              type="checkbox"
              checked={form.group}
              disabled={form.mode === "edit"}
              onChange={(e) => setForm({ ...form, group: e.target.checked })}
            />{" "}
            Groupe
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
            Rôle
            <select value={form.roleId} onChange={(e) => setForm({ ...form, roleId: Number(e.target.value) })}>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: "block", marginBottom: 8 }}>
            <input
              type="checkbox"
              checked={form.propagate}
              onChange={(e) => setForm({ ...form, propagate: e.target.checked })}
            />{" "}
            Propager aux enfants
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" disabled={!formOk || busy}>
              Enregistrer
            </button>
            <button type="button" onClick={() => setForm(null)}>
              Annuler
            </button>
          </div>
        </form>
      )}
    </div>
  );
});
