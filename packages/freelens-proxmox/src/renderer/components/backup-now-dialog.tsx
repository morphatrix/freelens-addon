import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { modeWarning } from "../../common/backups";
import { IPC } from "../../common/types";
import { notesTemplate } from "../../common/validate";
import { formatBytes, uiError } from "../format";
import { FormRow, UiScope } from "./ui";

import type { BackupCompress, BackupMode, BackupNowOptions, BackupStorage, PveResource } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

export interface BackupNowDialogProps {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  /** Storages already loaded by the caller; the dialog never opens without at least one. */
  storages: BackupStorage[];
  onClose: () => void;
  onTask: (upid: string, node: string) => void;
}

export const MODES: { value: BackupMode; label: string }[] = [
  { value: "snapshot", label: "Snapshot" },
  { value: "suspend", label: "Suspension" },
  { value: "stop", label: "Arrêt" },
];
const COMPRESSIONS: { value: BackupCompress; label: string }[] = [
  { value: "zstd", label: "zstd" },
  { value: "lzo", label: "lzo" },
  { value: "gzip", label: "gzip" },
  { value: "0", label: "Aucune" },
];

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <FormRow label={label}>{children}</FormRow>;
}

export function BackupNowDialog({ ipc, hostId, resource: r, storages, onClose, onTask }: BackupNowDialogProps) {
  const [storage, setStorage] = useState(storages[0]?.storage ?? "");
  const [mode, setMode] = useState<BackupMode>("snapshot");
  const [compress, setCompress] = useState<BackupCompress>("zstd");
  const [notes, setNotes] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const notesOk = notesTemplate(notes) !== null;
  const warning = modeWarning(mode, r.name, r.status === "running");
  const canRun = storage !== "" && notesOk && !running && r.vmid !== undefined;

  const start = async () => {
    if (r.vmid === undefined) return;
    setRunning(true);
    setError(null);
    const opts: BackupNowOptions = { storage, mode, compress, ...(notes ? { notes } : {}) };
    try {
      const upid: string = await ipc.invoke(IPC.backupNow, hostId, r.node, r.vmid, opts);
      onTask(upid, r.node);
      onClose();
    } catch (e) {
      // The dialog stays open with the error, and the button is usable again.
      setError(uiError(e));
      setRunning(false);
    }
  };

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard
            header={
              <h5 style={{ margin: 0 }}>
                Sauvegarder {r.type} {r.vmid} ({r.name})
              </h5>
            }
            done={onClose}
          >
            <WizardStep
              title="Sauvegarde"
              prevLabel="Annuler"
              nextLabel="Sauvegarder"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                if (canRun) void start();
                // The dialog closes itself once started: the wizard must not close it on a failure.
                return false;
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <Field label="Stockage">
                  <Select
                    value={storage}
                    options={storages.map((s) => ({
                      value: s.storage,
                      label: s.avail !== undefined ? `${s.storage} (${formatBytes(s.avail)} libres)` : s.storage,
                    }))}
                    onChange={(o) => o && setStorage(o.value)}
                  />
                </Field>
                <Field label="Mode">
                  <Select value={mode} options={MODES} onChange={(o) => o && setMode(o.value)} />
                </Field>
                {warning !== null && <div style={{ color: "var(--colorWarning)" }}>{warning}</div>}
                <Field label="Compression">
                  <Select value={compress} options={COMPRESSIONS} onChange={(o) => o && setCompress(o.value)} />
                </Field>
                <Field label="Notes">
                  <Input multiLine value={notes} onChange={setNotes} placeholder="Facultatif" />
                </Field>
                {!notesOk && (
                  <div style={{ color: "var(--colorError)" }}>
                    Notes invalides : 1024 caractères maximum (retours ligne et barres obliques inverses comptés
                    doubles), sans caractère de contrôle.
                  </div>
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

export interface BackupNowButtonProps {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  onTask: (upid: string, node: string) => void;
}

/** The "Sauvegarder maintenant" button: disabled, with the reason, while no backup storage is usable. */
export function BackupNowButton({ ipc, hostId, resource: r, onTask }: BackupNowButtonProps) {
  const [storages, setStorages] = useState<BackupStorage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const { node } = r;

  useEffect(() => {
    // A response of a superseded request (other node, StrictMode rerun) is ignored.
    let current = true;
    setStorages(null);
    setError(null);
    ipc
      .invoke(IPC.backupStorages, hostId, node)
      .then((list: BackupStorage[]) => current && setStorages(list))
      .catch((e: unknown) => current && setError(uiError(e)));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node]);

  const none = storages !== null && storages.length === 0;
  const tooltip =
    error !== null ? `Stockages indisponibles : ${error}` : none ? "Aucun stockage de sauvegarde" : undefined;
  return (
    <>
      <Button
        label="Sauvegarder maintenant"
        waiting={storages === null && error === null}
        disabled={storages === null || none}
        tooltip={tooltip}
        onClick={() => setOpen(true)}
      />
      {open && storages !== null && storages.length > 0 && (
        <BackupNowDialog
          ipc={ipc}
          hostId={hostId}
          resource={r}
          storages={storages}
          onClose={() => setOpen(false)}
          onTask={onTask}
        />
      )}
    </>
  );
}
