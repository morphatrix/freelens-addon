import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { roleLosesAdmin } from "../../../common/permissions";
import { ALWAYS_PRIVILEGES, IPC, ROLE_PRIVILEGE } from "../../../common/types";
import { errorMessage, uiError } from "../../format";
import { confirmText } from "../confirm";

import type { Privileges, VsPrivilege, VsRole } from "../../../common/types";
import type { IpcLike, VsphereStore } from "../../store";

const { Button, Notifications } = Renderer.Component;

const MAX_NAME = 80;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const cell = { padding: "2px 8px", textAlign: "left", verticalAlign: "top" } as const;
const LOCKOUT = "perte d acces possible";
const ROLE_RISK =
  "Ce rôle peut être celui qui vous donne l’accès d’administration : le modifier peut vous faire perdre l’accès à ce vCenter";
const ALWAYS: ReadonlySet<string> = new Set(ALWAYS_PRIVILEGES);

export const validRoleName = (n: string): boolean => n.trim().length > 0 && n.length <= MAX_NAME && !CONTROL.test(n);

/** Privileges grouped by group name, groups and entries sorted. Computed once per catalog. */
export function groupPrivileges(catalog: readonly VsPrivilege[]): [string, VsPrivilege[]][] {
  const by = new Map<string, VsPrivilege[]>();
  for (const p of catalog) {
    const list = by.get(p.group);
    if (list) list.push(p);
    else by.set(p.group, [p]);
  }
  return [...by.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([g, l]) => [g, l.sort((a, b) => a.id.localeCompare(b.id))]);
}

/** Keeps the groups with a match on the search (group name, id or label); entries are narrowed unless the group itself matches. */
export function filterGroups(groups: [string, VsPrivilege[]][], search: string): [string, VsPrivilege[]][] {
  const q = search.trim().toLowerCase();
  if (q === "") return groups;
  const out: [string, VsPrivilege[]][] = [];
  for (const [g, list] of groups) {
    if (g.toLowerCase().includes(q)) {
      out.push([g, list]);
      continue;
    }
    const hit = list.filter((p) => p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
    if (hit.length > 0) out.push([g, hit]);
  }
  return out;
}

/** Grouped checkboxes of the privilege catalog. Only the open groups render their entries. */
export function PrivilegePicker({
  groups,
  selected,
  readOnly,
  onChange,
}: {
  groups: [string, VsPrivilege[]][];
  selected: ReadonlySet<string>;
  readOnly: boolean;
  onChange: (next: Set<string>) => void;
}) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => filterGroups(groups, search), [groups, search]);
  const searching = search.trim() !== "";

  const toggleOpen = (g: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(g)) next.add(g);
      return next;
    });
  const toggleOne = (id: string) => {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    onChange(next);
  };
  const toggleGroup = (list: VsPrivilege[], on: boolean) => {
    const next = new Set(selected);
    for (const p of list) {
      if (on) next.add(p.id);
      else if (!ALWAYS.has(p.id)) next.delete(p.id);
    }
    onChange(next);
  };

  return (
    <div>
      <input
        aria-label="Filtrer les privilèges"
        placeholder="Filtrer les privilèges"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        style={{ width: "100%", marginBottom: 8 }}
      />
      <div style={{ maxHeight: 360, overflowY: "auto" }}>
        {shown.map(([g, list]) => {
          const count = list.filter((p) => selected.has(p.id)).length;
          const expanded = searching || open.has(g);
          const editable = list.filter((p) => !ALWAYS.has(p.id));
          const all = count === list.length;
          return (
            <div key={g} data-testid={`pgroup-${g}`}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleOpen(g)}
                  style={{ minWidth: 20 }}
                  title={expanded ? "Replier" : "Déplier"}
                >
                  {expanded ? "−" : "+"}
                </button>
                <input
                  type="checkbox"
                  aria-label={`Tout sélectionner : ${g}`}
                  checked={all}
                  ref={(el) => {
                    if (el) el.indeterminate = count > 0 && !all;
                  }}
                  disabled={readOnly || editable.length === 0}
                  onChange={(e) => toggleGroup(list, e.target.checked)}
                />
                <span>
                  {g} ({count}/{list.length})
                </span>
              </div>
              {expanded && (
                <div style={{ marginLeft: 48 }}>
                  {list.map((p) => (
                    <label key={p.id} style={{ display: "block" }} title={p.id}>
                      <input
                        type="checkbox"
                        checked={selected.has(p.id)}
                        disabled={readOnly || ALWAYS.has(p.id)}
                        onChange={() => toggleOne(p.id)}
                      />{" "}
                      {p.name === p.id ? p.id : `${p.name} (${p.id})`}
                      {ALWAYS.has(p.id) ? " : toujours inclus" : ""}
                    </label>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {shown.length === 0 && <div>Aucun privilège</div>}
      </div>
    </div>
  );
}

type Mode = { kind: "none" } | { kind: "view" } | { kind: "create"; from: number } | { kind: "edit" };

const withAlways = (ids: readonly string[]): Set<string> => new Set([...ids, ...ALWAYS_PRIVILEGES]);

export interface RolesSectionProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
}

/** Roles of the vCenter: list, details (privileges by group), creation by copy, edition and removal of custom roles. */
export const RolesSection = observer(({ store, ipc, hostId }: RolesSectionProps) => {
  const [roles, setRoles] = useState<VsRole[] | null>(null);
  const [catalog, setCatalog] = useState<VsPrivilege[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [privs, setPrivs] = useState<Record<string, boolean> | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: "none" });
  const [filter, setFilter] = useState("");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [r, c]: [VsRole[], VsPrivilege[]] = await Promise.all([
          ipc.invoke(IPC.rolesList, hostId),
          ipc.invoke(IPC.privilegeCatalog, hostId),
        ]);
        if (!live) return;
        if (!Array.isArray(r) || !Array.isArray(c)) throw new Error("rôles illisibles");
        setRoles(r);
        setCatalog(c);
        setError(null);
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, tick]);

  useEffect(() => {
    let live = true;
    setPrivs(null);
    void (async () => {
      try {
        const root: string = await ipc.invoke(IPC.adminRoot, hostId);
        const got: Privileges = await ipc.invoke(IPC.privileges, hostId, [root]);
        if (live) setPrivs(got?.[root] ?? null);
      } catch {
        // Unknown privileges leave the actions offered; main still refuses what is not granted.
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId]);

  const groups = useMemo(() => (catalog === null ? [] : groupPrivileges(catalog)), [catalog]);
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (roles ?? []).filter((r) => q === "" || r.name.toLowerCase().includes(q));
  }, [roles, filter]);
  const current = roles?.find((r) => r.id === selectedId);
  const currentSet = useMemo(() => new Set(current?.privileges ?? []), [current]);

  const missing = privs?.[ROLE_PRIVILEGE] === false ? ROLE_PRIVILEGE : undefined;
  const title = missing !== undefined ? `droit manquant : ${missing}` : undefined;

  const run = async (what: string, channel: string, args: unknown[], confirmed = false): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    try {
      const out = await ipc.invoke(channel, hostId, ...args, ...(channel === IPC.roleUpdate ? [confirmed] : []));
      if (store.selectedHostId !== hostId) return false;
      Notifications.ok(what);
      setMode({ kind: "none" });
      if (channel === IPC.roleRemove) setSelectedId(null);
      else if (channel === IPC.roleCreate && typeof out === "number") setSelectedId(out);
      setTick((n) => n + 1);
      return true;
    } catch (e) {
      if (!confirmed && channel === IPC.roleUpdate && errorMessage(e).includes(LOCKOUT)) {
        confirmText(`${ROLE_RISK}. Continuer ?`, "Modifier", () => void run(what, channel, args, true));
        return false;
      }
      Notifications.error(uiError(e));
      // The roles may have changed meanwhile: show what the vCenter really holds.
      setTick((n) => n + 1);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const startCreate = () => {
    const from = roles?.find((r) => r.id === selectedId) ?? roles?.find((r) => r.id === -2) ?? roles?.[0];
    setName("");
    setPicked(withAlways(from?.privileges ?? []));
    setMode({ kind: "create", from: from?.id ?? 0 });
  };
  const startEdit = (r: VsRole) => {
    setName(r.name);
    setPicked(withAlways(r.privileges));
    setMode({ kind: "edit" });
  };
  const copyFrom = (id: number) => {
    const from = roles?.find((r) => r.id === id);
    setPicked(withAlways(from?.privileges ?? []));
    setMode({ kind: "create", from: id });
  };

  const submit = () => {
    if (!validRoleName(name) || busy) return;
    const ids = [...picked];
    if (mode.kind === "create") void run(`Rôle « ${name.trim()} » créé`, IPC.roleCreate, [name.trim(), ids]);
    else if (mode.kind === "edit" && current && !current.system) {
      const what = `Rôle « ${name.trim()} » modifié`;
      const args = [current.id, name.trim(), ids];
      if (roleLosesAdmin(current, ids)) {
        confirmText(`${ROLE_RISK}. Continuer ?`, "Modifier", () => void run(what, IPC.roleUpdate, args, true));
      } else void run(what, IPC.roleUpdate, args);
    }
  };

  const remove = (r: VsRole) =>
    confirmText(
      `Supprimer le rôle « ${r.name} » ? Le vCenter refuse si des permissions l’utilisent.`,
      "Supprimer",
      () => void run(`Rôle « ${r.name} » supprimé`, IPC.roleRemove, [r.id]),
    );

  if (error !== null && roles === null) return <div style={{ color: "var(--colorError)" }}>{error}</div>;
  if (roles === null || catalog === null) return <div>Chargement…</div>;

  const dup = roles.some(
    (r) => r.name.toLowerCase() === name.trim().toLowerCase() && !(mode.kind === "edit" && r.id === current?.id),
  );
  const formOk = validRoleName(name) && !dup;
  const editing = mode.kind === "create" || mode.kind === "edit";

  return (
    <div style={{ marginBottom: 16 }}>
      {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <strong>Rôles ({roles.length})</strong>
        <input
          aria-label="Filtrer les rôles"
          placeholder="Filtrer les rôles"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Button
          outlined
          label="Nouveau rôle"
          disabled={busy || missing !== undefined}
          title={title}
          onClick={startCreate}
        />
      </div>
      <table style={{ width: "100%", marginBottom: 12 }}>
        <thead>
          <tr>
            <th style={cell}>Nom</th>
            <th style={cell}>Description</th>
            <th style={cell}>Privilèges</th>
            <th style={cell}>Type</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((r) => (
            <tr
              key={r.id}
              data-testid={`role-${r.id}`}
              style={{ cursor: "pointer", fontWeight: r.id === selectedId ? "bold" : undefined }}
              onClick={() => {
                if (busy) return;
                setSelectedId(r.id);
                setMode({ kind: "view" });
              }}
            >
              <td style={cell}>{r.name}</td>
              <td style={cell}>{r.summary}</td>
              <td style={cell}>{r.privileges.length}</td>
              <td style={cell}>{r.system ? "système" : "personnalisé"}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {editing && (
        <form
          aria-label={mode.kind === "create" ? "Créer un rôle" : "Modifier le rôle"}
          onSubmit={(e) => {
            e.preventDefault();
            if (formOk) submit();
          }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
            Nom
            <input value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} />
          </label>
          {name !== "" && !validRoleName(name) && (
            <div style={{ color: "var(--colorError)" }}>Nom de rôle invalide, 1 à 80 caractères</div>
          )}
          {dup && <div style={{ color: "var(--colorError)" }}>Un rôle porte déjà ce nom</div>}
          {mode.kind === "create" && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
              Copier les privilèges du rôle
              <select value={mode.from} onChange={(e) => copyFrom(Number(e.target.value))}>
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <PrivilegePicker groups={groups} selected={picked} readOnly={busy} onChange={setPicked} />
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button type="submit" disabled={!formOk || busy}>
              {mode.kind === "create" ? "Créer" : "Enregistrer"} ({picked.size} privilèges)
            </button>
            <button type="button" onClick={() => setMode(current ? { kind: "view" } : { kind: "none" })}>
              Annuler
            </button>
          </div>
        </form>
      )}

      {mode.kind === "view" && current && (
        <div data-testid="role-detail">
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
            <strong>{current.name}</strong>
            {current.system ? (
              <span>rôle système, lecture seule</span>
            ) : (
              <>
                <Button
                  outlined
                  label="Modifier"
                  disabled={busy || missing !== undefined}
                  title={title}
                  onClick={() => startEdit(current)}
                />
                <Button
                  accent
                  label="Supprimer"
                  disabled={busy || missing !== undefined}
                  title={title}
                  onClick={() => remove(current)}
                />
              </>
            )}
          </div>
          <PrivilegePicker groups={groups} selected={currentSet} readOnly onChange={() => undefined} />
        </div>
      )}
    </div>
  );
});
