import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { IPC_STORAGE } from "../../common/ipc-storage";
import { formatBytes, uiError } from "../format";
import { relatedTaskKey } from "../related-tasks";
import { deleteBlocker, groupContent } from "../storage-view";
import { confirmVolumeDelete } from "./confirm";
import { IsoUploadDialog } from "./iso-upload-dialog";
import { TemplatesDialog } from "./templates-dialog";
import { UrlDownloadDialog } from "./url-download-dialog";

import type { StorageItem } from "../../common/storage-content";
import type { PveResource, PveTask } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Spinner } = Renderer.Component;

export interface StorageContentPanelProps {
  ipc: IpcLike;
  hostId: string;
  /** A storage resource. */
  resource: PveResource;
  /** Resources of the host: guests give the vmids, storages the template targets. */
  resources: PveResource[];
  tasks: PveTask[];
  onTask: (upid: string, node: string) => void;
}

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; items: StorageItem[] };
type Dialog = "iso" | "url" | "apl" | null;

const CONTENT_TASK_TYPES = ["imgdel", "download", "imgcopy", "vzdump"] as const;
const cell = { padding: "4px 8px", textAlign: "left", verticalAlign: "top" } as const;
const errorStyle = { color: "var(--colorError)" } as const;
const formatTime = (s: number | undefined) => (s === undefined ? "-" : new Date(s * 1000).toLocaleString("fr-FR"));

export function StorageContentPanel({ ipc, hostId, resource: r, resources, tasks, onTask }: StorageContentPanelProps) {
  const { node } = r;
  const storage = r.storage ?? r.name;
  const kinds = r.content?.split(",") ?? [];
  const key = relatedTaskKey(tasks, undefined, CONTENT_TASK_TYPES);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);

  // The key and the counter are triggers only.
  useEffect(() => {
    let current = true;
    setLoad((cur) => (cur.status === "ok" ? cur : { status: "loading" }));
    ipc
      .invoke(IPC_STORAGE.contentList, hostId, node, storage)
      .then((items: StorageItem[]) => current && setLoad({ status: "ok", items }))
      .catch((e: unknown) => current && setLoad({ status: "error", message: uiError(e) }));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node, storage, key, reload]);

  const vmids = new Set(resources.filter((x) => x.vmid !== undefined).map((x) => x.vmid as number));
  const tmplStorages = resources
    .filter((x) => x.type === "storage" && x.node === node && x.content?.split(",").includes("vztmpl"))
    .map((x) => x.storage ?? x.name);
  const started = (upid: string, n: string) => {
    onTask(upid, n);
    setReload((c) => c + 1);
  };

  const remove = (it: StorageItem) => {
    setBusy(it.volid);
    setOpError(null);
    confirmVolumeDelete(
      it.volid,
      async () => {
        try {
          const upid: string | null = await ipc.invoke(IPC_STORAGE.contentDelete, hostId, node, storage, it.volid);
          if (upid === null) setReload((c) => c + 1);
          else started(upid, node);
        } catch (e) {
          setOpError(uiError(e));
        } finally {
          setBusy(null);
        }
      },
      () => setBusy(null),
    );
  };

  const close = () => setDialog(null);
  return (
    <div style={{ marginTop: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        {kinds.includes("iso") && <Button outlined label="Téléverser une ISO" onClick={() => setDialog("iso")} />}
        {(kinds.includes("iso") || kinds.includes("vztmpl")) && (
          <Button outlined label="Télécharger depuis une URL" onClick={() => setDialog("url")} />
        )}
        {kinds.includes("vztmpl") && <Button outlined label="Templates" onClick={() => setDialog("apl")} />}
      </div>
      {load.status === "loading" && (
        <div>
          <Spinner /> Chargement du contenu...
        </div>
      )}
      {load.status === "error" && <div style={errorStyle}>Contenu indisponible : {load.message}</div>}
      {load.status === "ok" &&
        (load.items.length === 0 ? (
          <div style={{ color: "var(--textColorSecondary)" }}>Aucun contenu</div>
        ) : (
          groupContent(load.items).map((g) => (
            <div key={`content-group:${hostId}/${r.id}/${g.content}`} style={{ marginBottom: 8 }}>
              <strong>{g.label}</strong>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <tbody>
                  {g.items.map((it) => (
                    <tr key={`content-item:${hostId}/${r.id}/${it.volid}`}>
                      <td style={{ ...cell, wordBreak: "break-all" }}>{it.volid}</td>
                      <td style={cell}>{formatBytes(it.size)}</td>
                      <td style={cell}>{formatTime(it.ctime)}</td>
                      <td style={{ ...cell, whiteSpace: "nowrap" }}>
                        {(() => {
                          const blocker = deleteBlocker(it, vmids);
                          return (
                            <Button
                              accent
                              label="Supprimer"
                              disabled={busy !== null || blocker !== null}
                              tooltip={blocker ?? undefined}
                              onClick={() => remove(it)}
                            />
                          );
                        })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))
        ))}
      {opError !== null && <div style={errorStyle}>{opError}</div>}
      {dialog === "iso" && (
        <IsoUploadDialog
          key={`iso-dialog:${hostId}/${r.id}`}
          ipc={ipc}
          hostId={hostId}
          node={node}
          storage={storage}
          onClose={close}
          onTask={started}
        />
      )}
      {dialog === "url" && (
        <UrlDownloadDialog
          key={`url-dialog:${hostId}/${r.id}`}
          ipc={ipc}
          hostId={hostId}
          node={node}
          storage={storage}
          contents={kinds}
          onClose={close}
          onTask={started}
        />
      )}
      {dialog === "apl" && (
        <TemplatesDialog
          key={`apl-dialog:${hostId}/${r.id}`}
          ipc={ipc}
          hostId={hostId}
          node={node}
          storage={storage}
          storages={tmplStorages.length > 0 ? tmplStorages : [storage]}
          onClose={close}
          onTask={started}
        />
      )}
    </div>
  );
}
