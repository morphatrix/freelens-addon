import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { isNoteText, isSnapshotName } from "../../common/validate";
import { errorMessage } from "../format";
import { relatedTaskKey, SNAPSHOT_TASK_TYPES } from "../related-tasks";
import { confirmSnapshot } from "./confirm";

import type { PveResource, PveTask, Snapshot } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Checkbox, Input, Spinner } = Renderer.Component;

export interface SnapshotsSectionProps {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  tasks: PveTask[];
  onTask: (upid: string, node: string) => void;
}

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; list: Snapshot[] };

const cell = { padding: "4px 8px", textAlign: "left", verticalAlign: "top" } as const;
const errorStyle = { color: "var(--colorError)" } as const;

const formatTime = (s: number | undefined) => (s === undefined ? "-" : new Date(s * 1000).toLocaleString("fr-FR"));

export function SnapshotsSection({ ipc, hostId, resource: r, tasks, onTask }: SnapshotsSectionProps) {
  const type = r.type;
  const { node, vmid } = r;
  const key = relatedTaskKey(tasks, vmid, SNAPSHOT_TASK_TYPES);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  // Name of the snapshot being operated on, or "" while one is being created. The parent keys the
  // section by guest, so that state never leaks from one guest to another.
  const [busy, setBusy] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [vmstate, setVmstate] = useState(false);

  // The key is a trigger only: a finished snapshot task means the list changed.
  useEffect(() => {
    // A response of a superseded request (other guest, new key, StrictMode rerun) is ignored.
    let current = true;
    setLoad((cur) => (cur.status === "ok" ? cur : { status: "loading" }));
    ipc
      .invoke(IPC.snapshotList, hostId, node, type, vmid)
      .then((list: Snapshot[]) => current && setLoad({ status: "ok", list }))
      .catch((e: unknown) => current && setLoad({ status: "error", message: errorMessage(e) }));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node, type, vmid, key]);

  const ramAllowed = type === "qemu" && r.status === "running";
  // A checked box must not come back after a restart: RAM is only offered for a running VM.
  useEffect(() => {
    if (!ramAllowed) setVmstate(false);
  }, [ramAllowed]);
  const nameOk = isSnapshotName(name);
  const descOk = isNoteText(description);

  const run = async (label: string, call: () => Promise<string>) => {
    setBusy(label);
    setOpError(null);
    try {
      onTask(await call(), node);
      return true;
    } catch (e) {
      setOpError(errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    const ok = await run("", () =>
      ipc.invoke(IPC.snapshotCreate, hostId, node, type, vmid, name, description, ramAllowed && vmstate),
    );
    if (ok) {
      setCreating(false);
      setName("");
      setDescription("");
      setVmstate(false);
    }
  };

  const operate = (op: "rollback" | "delete", s: Snapshot) => {
    // Disabled while the dialog is open, so that it cannot be opened twice.
    setBusy(s.name);
    confirmSnapshot(
      r,
      op,
      s.name,
      async () => {
        await run(s.name, () =>
          ipc.invoke(op === "rollback" ? IPC.snapshotRollback : IPC.snapshotDelete, hostId, node, type, vmid, s.name),
        );
      },
      () => setBusy(null),
    );
  };

  const idle = busy === null;
  return (
    <div style={{ marginTop: 16 }}>
      <h5 style={{ margin: "0 0 8px" }}>Snapshots</h5>
      {load.status === "loading" && (
        <div>
          <Spinner /> Chargement des snapshots...
        </div>
      )}
      {load.status === "error" && <div style={errorStyle}>Snapshots indisponibles : {load.message}</div>}
      {load.status === "ok" &&
        (load.list.length === 0 ? (
          <div style={{ color: "var(--textColorSecondary)" }}>Aucun snapshot</div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Nom</th>
                <th style={cell}>Date</th>
                <th style={cell}>Description</th>
                <th style={cell}>RAM</th>
                <th style={cell} />
              </tr>
            </thead>
            <tbody>
              {load.list.map((s) => (
                <tr key={s.name}>
                  <td style={cell}>
                    {s.name}
                    {s.current && <span style={{ color: "var(--colorSuccess)" }}> (actuel)</span>}
                  </td>
                  <td style={cell}>{formatTime(s.snaptime)}</td>
                  <td style={{ ...cell, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{s.description}</td>
                  <td style={cell}>{s.vmstate ? "Oui" : "Non"}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    <Button label="Revenir" disabled={!idle} onClick={() => operate("rollback", s)} />{" "}
                    <Button label="Supprimer" disabled={!idle} onClick={() => operate("delete", s)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      {opError !== null && <div style={errorStyle}>{opError}</div>}
      {!creating ? (
        <div style={{ marginTop: 8 }}>
          <Button label="Prendre un snapshot" disabled={!idle} onClick={() => setCreating(true)} />
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
          <Input autoFocus placeholder="Nom du snapshot" value={name} onChange={setName} />
          {name !== "" && !nameOk && (
            <div style={errorStyle}>
              Nom invalide : 2 à 40 caractères, lettre en premier, puis lettres, chiffres, _ ou -.
            </div>
          )}
          <Input multiLine placeholder="Description (facultatif)" value={description} onChange={setDescription} />
          {!descOk && <div style={errorStyle}>Description invalide : 8 Kio maximum, sans caractère de contrôle.</div>}
          {ramAllowed && <Checkbox label="Inclure la RAM" value={vmstate} onChange={setVmstate} />}
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              primary
              label="Créer"
              waiting={busy === ""}
              disabled={!idle || !nameOk || !descOk}
              onClick={() => void create()}
            />
            <Button label="Annuler" disabled={!idle} onClick={() => setCreating(false)} />
          </div>
        </div>
      )}
    </div>
  );
}
