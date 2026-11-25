import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { isBackupVolid } from "../../common/validate";
import { errorMessage, formatBytes } from "../format";
import { BACKUP_TASK_TYPES, relatedTaskKey } from "../related-tasks";
import { confirmBackupDelete } from "./confirm";
import { RestoreButton } from "./restore-dialog";

import type { BackupEntry, BackupStorage, PveResource, PveTask } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Spinner } = Renderer.Component;

export interface BackupsSectionProps {
  ipc: IpcLike;
  hostId: string;
  /** A storage with backup content (its archives) or a guest (its archives on every backup storage). */
  resource: PveResource;
  /** Resources of the host, for the restore dialog. */
  resources: PveResource[];
  tasks: PveTask[];
  onTask: (upid: string, node: string) => void;
}

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ok"; list: BackupEntry[]; failed: string[] };

const cell = { padding: "4px 8px", textAlign: "left", verticalAlign: "top" } as const;
const errorStyle = { color: "var(--colorError)" } as const;

const formatTime = (s: number | undefined) => (s === undefined ? "-" : new Date(s * 1000).toLocaleString("fr-FR"));

async function fetchBackups(
  ipc: IpcLike,
  hostId: string,
  node: string,
  type: PveResource["type"],
  vmid: number | undefined,
  storage: string,
): Promise<{ list: BackupEntry[]; failed: string[] }> {
  if (type === "storage") return { list: await ipc.invoke(IPC.backupList, hostId, node, storage), failed: [] };
  const storages: BackupStorage[] = await ipc.invoke(IPC.backupStorages, hostId, node);
  // One unavailable storage must not hide the archives of the others.
  const settled = await Promise.allSettled(
    storages.map((s) => ipc.invoke(IPC.backupList, hostId, node, s.storage) as Promise<BackupEntry[]>),
  );
  const failed: string[] = [];
  const list: BackupEntry[] = [];
  settled.forEach((res, i) => {
    if (res.status === "fulfilled") list.push(...res.value);
    else failed.push(`${storages[i]?.storage ?? "?"} (${errorMessage(res.reason)})`);
  });
  return {
    list: list
      .filter((b) => b.vmid === vmid && (b.kind === undefined || b.kind === type))
      .sort((a, b) => (b.ctime ?? 0) - (a.ctime ?? 0)),
    failed,
  };
}

export function BackupsSection({ ipc, hostId, resource: r, resources, tasks, onTask }: BackupsSectionProps) {
  const guest = r.type !== "storage";
  const { node, type, vmid } = r;
  const storage = r.storage ?? r.name;
  // A finished backup, restore or deletion task of any guest may change the list.
  const key = relatedTaskKey(tasks, undefined, BACKUP_TASK_TYPES);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);

  // The key and the counter are triggers only.
  useEffect(() => {
    // A response of a superseded request (other resource, new key, StrictMode rerun) is ignored.
    let current = true;
    setLoad((cur) => (cur.status === "ok" ? cur : { status: "loading" }));
    fetchBackups(ipc, hostId, node, type, vmid, storage)
      .then((res) => current && setLoad({ status: "ok", ...res }))
      .catch((e: unknown) => current && setLoad({ status: "error", message: errorMessage(e) }));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node, type, vmid, storage, key, reload]);

  const remove = (b: BackupEntry) => {
    // Disabled while the dialog is open, so that it cannot be opened twice.
    setBusy(b.volid);
    setOpError(null);
    confirmBackupDelete(
      b.volid,
      async () => {
        try {
          const upid: string | null = await ipc.invoke(IPC.backupDelete, hostId, node, b.volid);
          if (upid === null) setReload((n) => n + 1);
          else onTask(upid, node);
        } catch (e) {
          setOpError(errorMessage(e));
        } finally {
          setBusy(null);
        }
      },
      () => setBusy(null),
    );
  };

  const idle = busy === null;
  return (
    <div style={{ marginTop: 16 }}>
      <h5 style={{ margin: "0 0 8px" }}>Sauvegardes</h5>
      {load.status === "loading" && (
        <div>
          <Spinner /> Chargement des sauvegardes...
        </div>
      )}
      {load.status === "error" && <div style={errorStyle}>Sauvegardes indisponibles : {load.message}</div>}
      {load.status === "ok" &&
        (load.list.length === 0 ? (
          <div style={{ color: "var(--textColorSecondary)" }}>
            {guest ? "Aucune sauvegarde de cet invité" : "Aucune sauvegarde sur ce stockage"}
          </div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Date</th>
                <th style={cell}>{guest ? "Stockage" : "Invité"}</th>
                <th style={cell}>Taille</th>
                <th style={cell}>Notes</th>
                <th style={cell}>Protégée</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {load.list.map((b) => (
                <tr key={b.volid}>
                  <td style={cell}>{formatTime(b.ctime)}</td>
                  <td style={cell}>{guest ? b.storage : `${b.kind ?? "?"} ${b.vmid ?? "?"}`}</td>
                  <td style={cell}>{formatBytes(b.size)}</td>
                  <td style={{ ...cell, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{b.notes ?? ""}</td>
                  <td style={cell}>{b.protected ? "Oui" : "Non"}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    {!isBackupVolid(b.volid) && <span>Format non pris en charge</span>}
                    {isBackupVolid(b.volid) && (
                      <RestoreButton
                        ipc={ipc}
                        hostId={hostId}
                        node={node}
                        entry={b}
                        resources={resources}
                        disabled={!idle}
                        onTask={onTask}
                        {...(guest && vmid !== undefined ? { defaultVmid: vmid } : {})}
                      />
                    )}
                    {!b.protected && isBackupVolid(b.volid) && (
                      <>
                        {" "}
                        <Button label="Supprimer" disabled={!idle} onClick={() => remove(b)} />
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      {load.status === "ok" && load.failed.length > 0 && (
        <div style={errorStyle}>Stockages indisponibles : {load.failed.join(", ")}</div>
      )}
      {opError !== null && <div style={errorStyle}>{opError}</div>}
    </div>
  );
}
