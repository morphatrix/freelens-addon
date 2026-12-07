import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { RETENTION_KEYS } from "../../common/validate";
import { uiError } from "../format";
import { MODES } from "./backup-now-dialog";
import { confirmJobDelete } from "./confirm";
import { JobForm, RETENTION_LABELS } from "./job-form";
import { UiScope } from "./ui";

import type { BackupJob, PveResource, Retention } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Drawer, Spinner } = Renderer.Component;

export interface JobsPanelProps {
  ipc: IpcLike;
  hostId: string | undefined;
  open: boolean;
  resources: PveResource[];
  onClose: () => void;
}

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; list: BackupJob[] };

const cell = { padding: "4px 8px", textAlign: "left", verticalAlign: "top" } as const;
const errorStyle = { color: "var(--colorError)" } as const;

const formatTime = (s: number | undefined) => (s === undefined ? "-" : new Date(s * 1000).toLocaleString("fr-FR"));

const isPoolJob = (j: BackupJob) => !j.all && j.vmids.length === 0;

const editBlock = (j: BackupJob): string | undefined =>
  j.unsupported ?? (isPoolJob(j) ? "Modification non prise en charge" : undefined);

const selectionLabel = (j: BackupJob) =>
  j.all
    ? j.exclude
      ? `Toutes sauf ${j.exclude.join(", ")}`
      : "Toutes"
    : j.vmids.length > 0
      ? j.vmids.join(", ")
      : "Autre (pool)";

const COMPRESSION_LABELS: Record<string, string> = { zstd: "zstd", lzo: "lzo", gzip: "gzip", "0": "Aucune" };

function retentionLabel(r: Retention, keepAll: boolean | undefined): string {
  if (keepAll) return "Tout garder";
  const parts = RETENTION_KEYS.filter((k) => r[k] !== undefined).map((k) => `${RETENTION_LABELS[k]} : ${r[k]}`);
  return parts.length > 0 ? parts.join(", ") : "-";
}

interface FormTarget {
  key: number;
  job?: BackupJob;
}

function JobsContent({ ipc, hostId, resources }: { ipc: IpcLike; hostId: string; resources: PveResource[] }) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [form, setForm] = useState<FormTarget | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);

  // The counter is a trigger only: a saved or deleted job means the list changed.
  useEffect(() => {
    // A response of a superseded request (other host, new counter, StrictMode rerun) is ignored.
    let current = true;
    setLoad((cur) => (cur.status === "ok" ? cur : { status: "loading" }));
    ipc
      .invoke(IPC.jobsList, hostId)
      .then((list: BackupJob[]) => current && setLoad({ status: "ok", list }))
      .catch((e: unknown) => current && setLoad({ status: "error", message: uiError(e) }));
    return () => {
      current = false;
    };
  }, [ipc, hostId, reload]);

  const remove = (j: BackupJob) => {
    // Disabled while the dialog is open, so that it cannot be opened twice.
    setBusy(j.id);
    setOpError(null);
    confirmJobDelete(
      j.id,
      j.schedule,
      async () => {
        try {
          await ipc.invoke(IPC.jobDelete, hostId, j.id);
          setReload((n) => n + 1);
        } catch (e) {
          setOpError(uiError(e));
        } finally {
          setBusy(null);
        }
      },
      () => setBusy(null),
    );
  };

  const idle = busy === null;
  return (
    <div style={{ padding: "var(--padding)" }}>
      {load.status === "loading" && (
        <div>
          <Spinner /> Chargement des jobs...
        </div>
      )}
      {load.status === "error" && <div style={errorStyle}>Jobs indisponibles : {load.message}</div>}
      {load.status === "ok" &&
        (load.list.length === 0 ? (
          <div style={{ color: "var(--textColorSecondary)" }}>Aucune sauvegarde planifiée</div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Actif</th>
                <th style={cell}>Planification</th>
                <th style={cell}>Stockage</th>
                <th style={cell}>Sélection</th>
                <th style={cell}>Mode</th>
                <th style={cell}>Compression</th>
                <th style={cell}>Rétention</th>
                <th style={cell}>Prochaine exécution</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {load.list.map((j) => (
                <tr key={j.id}>
                  <td style={cell}>{j.enabled ? "Oui" : "Non"}</td>
                  <td style={cell}>{j.schedule}</td>
                  <td style={cell}>{j.storage}</td>
                  <td style={{ ...cell, wordBreak: "break-word" }}>{selectionLabel(j)}</td>
                  <td style={cell}>{MODES.find((m) => m.value === j.mode)?.label ?? j.mode}</td>
                  <td style={cell}>
                    {j.compress === undefined ? "-" : (COMPRESSION_LABELS[j.compress] ?? j.compress)}
                  </td>
                  <td style={{ ...cell, wordBreak: "break-word" }}>{retentionLabel(j.retention, j.keepAll)}</td>
                  <td style={cell}>{formatTime(j.nextRun)}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    <Button
                      label="Modifier"
                      disabled={!idle || editBlock(j) !== undefined}
                      tooltip={editBlock(j)}
                      onClick={() => setForm({ key: Date.now(), job: j })}
                    />{" "}
                    <Button accent label="Supprimer" disabled={!idle} onClick={() => remove(j)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      {opError !== null && <div style={errorStyle}>{opError}</div>}
      <div style={{ marginTop: 12 }}>
        <Button
          label="+ Ajouter une sauvegarde planifiée"
          primary
          disabled={!idle}
          onClick={() => setForm({ key: Date.now() })}
        />
      </div>
      {form && (
        <JobForm
          key={form.key}
          ipc={ipc}
          hostId={hostId}
          job={form.job}
          resources={resources}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            setReload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}

/** Scheduled backup jobs of the host, in a drawer. */
export function JobsPanel({ ipc, hostId, open, resources, onClose }: JobsPanelProps) {
  return (
    <Drawer open={open} title="Sauvegardes planifiées" onClose={onClose} size="900px">
      {open && hostId !== undefined && (
        <UiScope>
          <JobsContent key={hostId} ipc={ipc} hostId={hostId} resources={resources} />
        </UiScope>
      )}
    </Drawer>
  );
}
