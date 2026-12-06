import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { IPC, VM_PRIVILEGE } from "../../common/types";
import { uiError } from "../format";
import { confirmText } from "./confirm";
import { DeleteVmForm, NotesForm, RenameVmForm } from "./vm-dialogs";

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

type Mode = "none" | "rename" | "notes" | "delete";

/** Delete, rename, notes and template conversion of a VM; the buttons follow the privileges known on the VM. */
export const VmLifecycleSection = observer(({ store, ipc, hostId, vm, onTask }: VmLifecycleSectionProps) => {
  const [mode, setMode] = useState<Mode>("none");
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const got: unknown = await ipc.invoke(IPC.vmNotesGet, hostId, vm.id);
        if (live) setNotes(typeof got === "string" ? got : "");
      } catch {
        if (live) setNotes(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, vm.id, tick]);

  /** Runs an IPC call; a task ref opens the task, no result is a done operation. */
  const call = async (what: string, channel: string, ...args: unknown[]) => {
    setBusy(true);
    try {
      const res: unknown = await ipc.invoke(channel, hostId, vm.id, ...args);
      if (store.selectedHostId !== hostId) return;
      if (typeof res === "string") {
        onTask(res);
        setTick((n) => n + 1);
      } else Notifications.ok(`${vm.name} : ${what} fait`);
      setMode("none");
    } catch (e) {
      Notifications.error(`${vm.name} : ${uiError(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const btn = (label: string, priv: string, onClick: () => void, off?: string) => {
    const m = store.missingPrivilegeId(vm.id, priv);
    return (
      <Button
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
        {btn("Notes", VM_PRIVILEGE.notes, () => setMode("notes"))}
        {template
          ? btn("Convertir en VM", VM_PRIVILEGE.markAsVm, () =>
              confirmText(`Convertir le modèle « ${vm.name} » en VM ?`, "Convertir", () =>
                call("Conversion en VM", IPC.vmMarkVm),
              ),
            )
          : btn(
              "Convertir en modèle",
              VM_PRIVILEGE.markAsTemplate,
              () =>
                confirmText(`Convertir la VM « ${vm.name} » en modèle ?`, "Convertir", () =>
                  call("Conversion en modèle", IPC.vmMarkTemplate),
                ),
              vm.powerState === "poweredOff" ? undefined : "éteindre la VM d’abord",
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
          onSubmit={(n) => void call("Notes", IPC.vmNotesSet, n)}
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
      {mode !== "notes" && notes !== null && notes !== "" && (
        <div data-testid="vm-notes" style={{ whiteSpace: "pre-wrap", color: "var(--textColorSecondary)" }}>
          {notes}
        </div>
      )}
    </div>
  );
});
