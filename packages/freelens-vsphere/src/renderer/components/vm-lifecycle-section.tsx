import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { IPC, VM_PRIVILEGE } from "../../common/types";
import { uiError } from "../format";
import { confirmText } from "./confirm";
import { CloneVmForm, DeleteVmForm, MigrateVmForm, NotesForm, RenameVmForm } from "./vm-dialogs";

import type { VsObject } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, Notifications } = Renderer.Component;

export interface VmLifecycleSectionProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
  vm: VsObject;
  /** Opens the detail of the task an action started. */
  onTask: (key: string) => void;
}

type Mode = "none" | "rename" | "notes" | "delete" | "clone" | "migrate";

/** Delete, rename, notes and template conversion of a VM; the buttons follow the privileges known on the VM. */
export const VmLifecycleSection = observer(({ store, ipc, hostId, vm, onTask }: VmLifecycleSectionProps) => {
  const [mode, setMode] = useState<Mode>("none");
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [notesError, setNotesError] = useState<string | null>(null);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const got: unknown = await ipc.invoke(IPC.vmNotesGet, hostId, vm.id);
        if (!live) return;
        setNotes(typeof got === "string" ? got : "");
        setNotesError(null);
      } catch (e) {
        if (live) setNotesError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, vm.id, tick]);

  // Tasks of this VM that reached a terminal state: the first run records those already there, later ones re-read
  // the notes (the save task may still run when its ref comes back).
  const done = store.tasks
    .filter((t) => t.entityId === vm.id && (t.state === "success" || t.state === "error"))
    .map((t) => t.key)
    .sort()
    .join(",");
  useEffect(() => {
    const keys = done === "" ? [] : done.split(",");
    if (seen.current === null) {
      seen.current = new Set(keys);
      return;
    }
    const fresh = keys.filter((k) => !seen.current?.has(k));
    for (const k of fresh) seen.current.add(k);
    if (fresh.length > 0) setTick((n) => n + 1);
  }, [done]);

  /** Runs an IPC call; a task ref opens the task, no result is a done operation. */
  const call = async (what: string, channel: string, ...args: unknown[]): Promise<boolean> => {
    setBusy(true);
    try {
      const res: unknown = await ipc.invoke(channel, hostId, vm.id, ...args);
      if (store.selectedHostId !== hostId) return false;
      if (typeof res === "string") onTask(res);
      else Notifications.ok(`${vm.name} : ${what} fait`);
      setMode("none");
      return true;
    } catch (e) {
      Notifications.error(`${vm.name} : ${uiError(e)}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const btn = (label: string, priv: string, onClick: () => void, off?: string) => {
    const m = store.missingPrivilegeId(vm.id, priv);
    return (
      <Button
        outlined={!/^(Retirer|Supprimer|Tout supprimer|Désenregistrer)/.test(label)}
        accent={/^(Retirer|Supprimer|Tout supprimer|Désenregistrer)/.test(label)}
        label={label}
        disabled={busy || m !== undefined || off !== undefined}
        title={m !== undefined ? `droit manquant : ${m}` : off}
        onClick={onClick}
      />
    );
  };

  const template = vm.template === true;
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        {btn("Renommer", VM_PRIVILEGE.rename, () => setMode("rename"))}
        {btn("Notes", VM_PRIVILEGE.notes, () => setMode("notes"), notes === null ? "notes non chargées" : undefined)}
        {template
          ? btn("Convertir en VM", VM_PRIVILEGE.markAsVm, () =>
              confirmText(
                `Convertir le modèle « ${vm.name} » en VM ?`,
                "Convertir",
                async () => void (await call("Conversion en VM", IPC.vmMarkVm)),
              ),
            )
          : btn(
              "Convertir en modèle",
              VM_PRIVILEGE.markAsTemplate,
              () =>
                confirmText(
                  `Convertir la VM « ${vm.name} » en modèle ?`,
                  "Convertir",
                  async () => void (await call("Conversion en modèle", IPC.vmMarkTemplate)),
                ),
              vm.powerState === "poweredOff" ? undefined : "éteindre la VM d’abord",
            )}
        {btn(template ? "Déployer" : "Cloner", template ? VM_PRIVILEGE.deployTemplate : VM_PRIVILEGE.clone, () =>
          setMode("clone"),
        )}
        {btn("Migrer", vm.powerState === "poweredOn" ? VM_PRIVILEGE.hotMigrate : VM_PRIVILEGE.coldMigrate, () =>
          setMode("migrate"),
        )}
        {btn(
          "Supprimer la VM",
          VM_PRIVILEGE.delete,
          () => setMode("delete"),
          vm.powerState === "poweredOn" ? "éteindre la VM d’abord" : undefined,
        )}
      </div>
      {mode === "rename" && (
        <RenameVmForm
          name={vm.name}
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={(n) => void call("Renommer", IPC.vmRename, n)}
        />
      )}
      {mode === "notes" && (
        <NotesForm
          notes={notes ?? ""}
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={(n) =>
            void call("Notes", IPC.vmNotesSet, n).then((saved) => {
              if (saved) setNotes(n);
            })
          }
        />
      )}
      {mode === "clone" && (
        <CloneVmForm
          vmName={vm.name}
          template={template}
          hosts={store.hostsOf(vm.id)}
          datastores={store.datastoresOf(vm.id)}
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={(req) => void call("Clonage", IPC.vmClone, req)}
        />
      )}
      {mode === "migrate" && (
        <MigrateVmForm
          currentHost={vm.host}
          hosts={store.hostsOf(vm.id)}
          datastores={store.datastoresOf(vm.id)}
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={(req) => {
            const nameOf = (id: string | undefined) =>
              id === undefined ? undefined : (store.byId.get(id)?.name ?? id);
            const parts = [
              req.hostRef !== undefined ? `hôte : ${nameOf(vm.host) ?? "?"} → ${nameOf(req.hostRef)}` : undefined,
              req.datastoreRef !== undefined ? `datastore : → ${nameOf(req.datastoreRef)}` : undefined,
            ].filter((p) => p !== undefined);
            confirmText(
              `Migrer la VM « ${vm.name} »${vm.powerState === "poweredOn" ? " allumée" : ""} (${parts.join(" ; ")}) ?`,
              "Migrer",
              async () => void (await call("Migration", IPC.vmMigrate, req)),
            );
          }}
        />
      )}
      {mode === "delete" && (
        <DeleteVmForm
          name={vm.name}
          busy={busy}
          onCancel={() => setMode("none")}
          onSubmit={() => void call("Supprimer", IPC.vmDelete)}
        />
      )}
      {notesError !== null && notes === null && <div style={{ color: "var(--colorError)" }}>{notesError}</div>}
      {mode !== "notes" && notes !== null && notes !== "" && (
        <div data-testid="vm-notes" style={{ whiteSpace: "pre-wrap", color: "var(--textColorSecondary)" }}>
          {notes}
        </div>
      )}
    </div>
  );
});
