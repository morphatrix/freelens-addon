import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { isVmid } from "../../common/validate";
import { uiError } from "../format";
import { restoreCheck, restoreConflict } from "../restore";
import { confirmRestore } from "./confirm";
import { FormRow, UiScope } from "./ui";

import type { BackupEntry, PveResource, RestoreOptions } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

export interface RestoreDialogProps {
  ipc: IpcLike;
  hostId: string;
  node: string;
  entry: BackupEntry;
  /** Resources of the host: guests give the existing vmids, storages the restore targets. */
  resources: PveResource[];
  /** Target proposed instead of the next free vmid. */
  defaultVmid?: number;
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

const DEFAULT_STORAGE = "";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <FormRow label={label}>{children}</FormRow>;
}

export function RestoreDialog({
  ipc,
  hostId,
  node,
  entry,
  resources,
  defaultVmid,
  onClose,
  onTask,
}: RestoreDialogProps) {
  // The restore type comes from the archive name, never from the user.
  const kind = entry.kind;
  const [vmidText, setVmidText] = useState(defaultVmid !== undefined ? String(defaultVmid) : "");
  const [storage, setStorage] = useState(DEFAULT_STORAGE);
  const [start, setStart] = useState(false);
  const [typed, setTyped] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (defaultVmid !== undefined) return;
    // A response of a superseded request (dialog closed, StrictMode rerun) is ignored.
    let current = true;
    ipc
      .invoke(IPC.nextVmid, hostId)
      .then((n: number) => current && setVmidText((cur) => (cur === "" ? String(n) : cur)))
      .catch((e: unknown) => current && setError(`Prochain vmid indisponible : ${uiError(e)}`));
    return () => {
      current = false;
    };
  }, [ipc, hostId, defaultVmid]);

  const guests = resources.filter((r) => (r.type === "qemu" || r.type === "lxc") && r.vmid !== undefined);
  const existing = new Set(guests.map((r) => r.vmid as number));
  const wanted = kind === "lxc" ? "rootdir" : "images";
  const targets = resources.filter(
    (r) => r.type === "storage" && r.node === node && r.storage && r.content?.split(",").includes(wanted),
  );

  const target = /^\d+$/.test(vmidText.trim()) ? Number(vmidText.trim()) : Number.NaN;
  const vmidOk = isVmid(target);
  const conflict = vmidOk && kind !== undefined ? restoreConflict({ target, kind, node, guests }) : null;
  // A conflicting target is never restored onto, so force is never computed for it.
  const check = vmidOk && conflict === null ? restoreCheck({ target, existing, typed }) : { force: false, ok: false };
  const replaced = vmidOk && check.force ? guests.find((r) => r.vmid === target) : undefined;
  const canRun = kind !== undefined && vmidOk && conflict === null && check.ok && !running;

  const submit = () => {
    if (!canRun || kind === undefined) return;
    setRunning(true);
    setError(null);
    const opts: RestoreOptions = {
      vmid: target,
      ...(storage !== DEFAULT_STORAGE ? { storage } : {}),
      force: check.force,
      start,
    };
    confirmRestore(
      {
        volid: entry.volid,
        kind,
        vmid: target,
        force: check.force,
        replaces: replaced ? { type: replaced.type, name: replaced.name } : undefined,
      },
      async () => {
        try {
          const upid: string = await ipc.invoke(IPC.backupRestore, hostId, node, entry.volid, opts);
          onTask(upid, node);
          onClose();
        } catch (e) {
          // The dialog stays open with the error, and the button is usable again.
          setError(uiError(e));
          setRunning(false);
        }
      },
      () => setRunning(false),
    );
  };

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>Restaurer {entry.volid}</h5>} done={onClose}>
            <WizardStep
              title="Restauration"
              prevLabel="Annuler"
              nextLabel="Restaurer"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                submit();
                // The dialog closes itself once started: the wizard must not close it.
                return false;
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {kind === undefined && (
                  <div style={{ color: "var(--colorError)" }}>Type de l'archive inconnu : restauration impossible.</div>
                )}
                <Field label="Identifiant cible">
                  <Input value={vmidText} onChange={setVmidText} />
                </Field>
                {vmidText !== "" && !vmidOk && (
                  <div style={{ color: "var(--colorError)" }}>Identifiant invalide : entier de 100 à 999999999.</div>
                )}
                <Field label="Stockage cible">
                  <Select
                    value={storage}
                    options={[
                      { value: DEFAULT_STORAGE, label: "Par défaut" },
                      ...targets.map((s) => ({ value: s.storage as string, label: s.storage as string })),
                    ]}
                    onChange={(o) => o && setStorage(o.value)}
                  />
                </Field>
                <Checkbox label="Démarrer après restauration" value={start} onChange={setStart} />
                {conflict !== null && (
                  <div style={{ color: "var(--colorError)" }}>
                    Le vmid {target} est un {conflict.type} sur {conflict.node} : choisissez un autre numéro.
                  </div>
                )}
                {check.force && (
                  <>
                    {replaced?.status === "running" && (
                      <div style={{ color: "var(--colorWarning)" }}>
                        {replaced.name} est en cours d'exécution : Proxmox exige de l'arrêter avant la restauration.
                      </div>
                    )}
                    <div style={{ color: "var(--colorWarning)" }}>
                      Le contenu de {replaced?.type ?? kind} {target} ({replaced?.name ?? "?"}) sera remplacé.
                    </div>
                    <Field label={`Retapez ${target} pour confirmer`}>
                      <Input value={typed} onChange={setTyped} />
                    </Field>
                  </>
                )}
                {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}

export interface RestoreButtonProps extends Omit<RestoreDialogProps, "onClose"> {
  disabled?: boolean;
}

/** The per-row "Restaurer" button, which opens the dialog. */
export function RestoreButton({ disabled, ...props }: RestoreButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button label="Restaurer" disabled={disabled || props.entry.kind === undefined} onClick={() => setOpen(true)} />
      {open && <RestoreDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}
