import { Renderer } from "@freelensapp/extensions";
import { useEffect, useRef, useState } from "react";
import { DS_PRIVILEGE, IPC } from "../../common/types";
import { isDsSegment } from "../../common/validate";
import { formatBytes, formatDate, uiError } from "../format";
import { findTransfer, onTransferDone } from "../transfers-store";
import { confirmText } from "./confirm";

import type {
  DsEntry,
  DsListing,
  HostVisible,
  Privileges,
  TransferStart,
  UploadConflict,
  VsObject,
} from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Notifications } = Renderer.Component;

export interface DatastoreBrowserProps {
  ipc: IpcLike;
  hostId: string;
  ds: Pick<VsObject, "id" | "name">;
  /** Pick mode: only folders and ISO files, and a file is chosen instead of acted on; receives `[ds] path`. */
  onPick?: (isoPath: string) => void;
  /** Opens the detail of the task an action started. */
  onTask?: (key: string) => void;
}

const KIND_LABEL: Record<DsEntry["kind"], string> = {
  folder: "Dossier",
  file: "Fichier",
  iso: "Image ISO",
  vmdk: "Disque virtuel",
  vmx: "Configuration de VM",
  other: "Autre",
};

const KIND_ICON: Record<DsEntry["kind"], string> = {
  folder: "📁",
  file: "📄",
  iso: "💿",
  vmdk: "💽",
  vmx: "⚙",
  other: "📄",
};

const DELETE_REFRESH_MS = 2000;

/** Folders first, then by name. */
export function sortEntries(entries: DsEntry[]): DsEntry[] {
  return entries.slice().sort((a, b) => {
    const fa = a.kind === "folder" ? 0 : 1;
    const fb = b.kind === "folder" ? 0 : 1;
    return fa - fb || a.name.localeCompare(b.name);
  });
}

/** Path of the ISO in the form the CD drive takes. */
export const isoPathOf = (dsName: string, path: string): string => `[${dsName}] ${path}`;

const cellStyle = { padding: "2px 8px", textAlign: "left" } as const;

/** One level of a datastore at a time: navigation, download, upload, new folder and delete; or an ISO picker. */
export function DatastoreBrowser({ ipc, hostId, ds, onPick, onTask }: DatastoreBrowserProps) {
  const pick = onPick !== undefined;
  const [path, setPath] = useState("");
  const [listing, setListing] = useState<DsListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [privs, setPrivs] = useState<Record<string, boolean> | null>(null);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const busyRef = useRef(false);
  const started = useRef<Set<string>>(new Set());
  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    let live = true;
    setListing(null);
    setError(null);
    void (async () => {
      try {
        const got: DsListing = await ipc.invoke(IPC.dsBrowse, hostId, ds.id, path);
        if (!live) return;
        if (typeof got !== "object" || got === null || !Array.isArray(got.entries)) throw new Error("liste illisible");
        setListing(got);
      } catch (e) {
        if (live) setError(uiError(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [ipc, hostId, ds.id, path, tick]);

  useEffect(() => {
    let live = true;
    ipc
      .invoke(IPC.privileges, hostId, [ds.id])
      .then((got: Privileges) => {
        if (live) setPrivs(got?.[ds.id] ?? null);
      })
      // Unknown privileges leave the actions offered; main still refuses what is not granted.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [ipc, hostId, ds.id]);

  // An upload started here ends: show the new file. The subscription is removed with the effect.
  useEffect(() => {
    const off = onTransferDone((ev) => {
      if (started.current.delete(ev.id)) setTick((n) => n + 1);
    });
    const pending = timers.current;
    return () => {
      off();
      for (const t of pending) clearTimeout(t);
      pending.clear();
    };
  }, [ipc]);

  const missing = (priv: string): string | undefined => (privs?.[priv] === false ? priv : undefined);
  const reasonOf = (priv: string): string | undefined => {
    const m = missing(priv);
    return m === undefined ? undefined : `droit manquant : ${m}`;
  };

  const guard = async (fn: () => Promise<void>): Promise<void> => {
    // A confirmation dialog stays open while another action runs: its callback must not start a second one.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      Notifications.error(`${ds.name} : ${uiError(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const go = (p: string) => {
    setNewName(null);
    setPath(p);
  };
  const relPath = (name: string) => (path === "" ? name : `${path}/${name}`);

  const download = (e: DsEntry) =>
    guard(async () => {
      await ipc.invoke(IPC.dsDownload, hostId, ds.id, e.path);
    });

  const watch = (t: TransferStart) => {
    // The end may have been reported before the reply reached this view.
    if (findTransfer(t.id)?.state === "done") setTick((n) => n + 1);
    else started.current.add(t.id);
  };

  const upload = (): Promise<void> =>
    guard(async () => {
      const res: TransferStart | UploadConflict | null = await ipc.invoke(IPC.dsUpload, hostId, ds.id, path);
      if (res === null) return;
      if ("exists" in res) {
        const { exists, token } = res;
        // Escape or a click outside may not call cancel: the token then expires in main.
        confirmText(
          `Remplacer ${exists} ? Si le téléversement est annulé ou échoue, le fichier existant est perdu.`,
          "Remplacer",
          () =>
            guard(async () => {
              watch(await ipc.invoke(IPC.dsUploadConfirm, token));
            }),
        );
        return;
      }
      watch(res);
    });

  const remove = (e: DsEntry) =>
    confirmText(
      `Supprimer ${e.kind === "folder" ? "le dossier" : "le fichier"} « ${e.name} » de [${ds.name}]${e.kind === "folder" ? " et tout son contenu" : ""} ?`,
      "Supprimer",
      () =>
        guard(async () => {
          const task: unknown = await ipc.invoke(IPC.dsDelete, hostId, ds.id, e.path);
          if (typeof task === "string") onTask?.(task);
          Notifications.ok(`${e.name} : suppression demandée`);
          const t = setTimeout(() => {
            timers.current.delete(t);
            setTick((n) => n + 1);
          }, DELETE_REFRESH_MS);
          timers.current.add(t);
        }),
    );

  const mkdir = () => {
    const name = (newName ?? "").trim();
    if (!isDsSegment(name)) return;
    void guard(async () => {
      await ipc.invoke(IPC.dsMkdir, hostId, ds.id, relPath(name));
      setNewName(null);
      setTick((n) => n + 1);
    });
  };

  const entries = sortEntries(listing?.entries ?? []).filter((e) => !pick || e.kind === "folder" || e.kind === "iso");
  const parts = path === "" ? [] : path.split("/");
  const nameOk = newName !== null && isDsSegment(newName.trim());

  const btn = (label: string, onClick: () => void, priv: string) => (
    <Button
      outlined={!/^(Retirer|Supprimer|Tout supprimer|Désenregistrer)/.test(label)}
      accent={/^(Retirer|Supprimer|Tout supprimer|Désenregistrer)/.test(label)}
      label={label}
      disabled={busy || missing(priv) !== undefined}
      title={reasonOf(priv)}
      onClick={onClick}
    />
  );

  return (
    <div aria-label={`Datastore ${ds.name}`} style={{ marginBottom: 16 }}>
      <nav aria-label="Fil d’Ariane" style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
        <button type="button" onClick={() => go("")} disabled={parts.length === 0}>
          {ds.name}
        </button>
        {parts.map((seg, i) => (
          <span key={parts.slice(0, i + 1).join("/")}>
            {"/ "}
            <button type="button" onClick={() => go(parts.slice(0, i + 1).join("/"))} disabled={i === parts.length - 1}>
              {seg}
            </button>
          </span>
        ))}
      </nav>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        <Button outlined label="Rafraîchir" disabled={busy} onClick={() => setTick((n) => n + 1)} />
        {!pick && btn("Nouveau dossier", () => setNewName(""), DS_PRIVILEGE.fileManagement)}
        {!pick && btn("Téléverser", () => void upload(), DS_PRIVILEGE.fileManagement)}
      </div>
      {newName !== null && (
        <form
          aria-label="Nouveau dossier"
          style={{ marginBottom: 8 }}
          onSubmit={(ev) => {
            ev.preventDefault();
            if (nameOk && !busy) mkdir();
          }}
        >
          <label style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
            Nom du dossier
            <input value={newName} onChange={(ev) => setNewName(ev.target.value)} />
          </label>
          {newName !== "" && !nameOk && (
            <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>
              Nom invalide : sans « / » ni « \ », sans caractère de contrôle, 255 caractères au plus.
            </div>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" disabled={!nameOk || busy}>
              Créer
            </button>
            <button type="button" onClick={() => setNewName(null)}>
              Annuler
            </button>
          </div>
        </form>
      )}
      {error !== null && <div style={{ color: "var(--colorError)", marginBottom: 8 }}>{error}</div>}
      {listing === null && error === null && <div>Lecture du datastore…</div>}
      {listing?.truncated === true && (
        <div style={{ color: "var(--colorWarning)", marginBottom: 8 }}>Liste tronquée à 2000 entrées</div>
      )}
      {listing !== null && entries.length === 0 && (
        <div style={{ color: "var(--textColorSecondary)" }}>{pick ? "Aucun dossier ni ISO" : "Dossier vide"}</div>
      )}
      {entries.length > 0 && (
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={cellStyle}>Nom</th>
              <th style={cellStyle}>Type</th>
              <th style={cellStyle}>Taille</th>
              <th style={cellStyle}>Modifié</th>
              <th style={cellStyle} />
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.path} data-testid={`ds-${e.path}`}>
                <td style={cellStyle}>
                  <span aria-hidden="true">{KIND_ICON[e.kind]} </span>
                  {e.name}
                </td>
                <td style={cellStyle}>{KIND_LABEL[e.kind]}</td>
                <td style={cellStyle}>{e.kind === "folder" ? "-" : formatBytes(e.size)}</td>
                <td style={cellStyle}>{formatDate(e.modified)}</td>
                <td style={{ ...cellStyle, display: "flex", gap: 4 }}>
                  {e.kind === "folder" && <Button outlined label="Ouvrir" disabled={busy} onClick={() => go(e.path)} />}
                  {pick && e.kind === "iso" && (
                    <Button outlined label="Choisir" onClick={() => onPick(isoPathOf(ds.name, e.path))} />
                  )}
                  {!pick && e.kind !== "folder" && btn("Télécharger", () => void download(e), DS_PRIVILEGE.browse)}
                  {!pick && btn("Supprimer", () => remove(e), DS_PRIVILEGE.fileManagement)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** ISO choice for a VM: the datastores its host sees, then the browser in pick mode on the one chosen. */
export function IsoPicker({
  ipc,
  hostId,
  hostRef,
  datastores,
  onPick,
}: {
  ipc: IpcLike;
  hostId: string;
  /** MoRef of the VM's host; undefined when unknown. */
  hostRef: string | undefined;
  /** Datastores of the inventory by id: names come from here, never from the visibility answer. */
  datastores: Map<string, Pick<VsObject, "id" | "name">>;
  onPick: (isoPath: string) => void;
}) {
  const [visible, setVisible] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dsId, setDsId] = useState("");

  useEffect(() => {
    let live = true;
    setVisible(null);
    setError(null);
    setDsId("");
    if (hostRef === undefined) {
      setError("Hôte de la VM inconnu");
      return;
    }
    ipc
      .invoke(IPC.hostVisible, hostId, hostRef)
      .then((got: HostVisible) => {
        if (live) setVisible(Array.isArray(got?.datastores) ? got.datastores : []);
      })
      .catch((e: unknown) => {
        if (live) setError(uiError(e));
      });
    return () => {
      live = false;
    };
  }, [ipc, hostId, hostRef]);

  const choices = (visible ?? []).flatMap((id) => {
    const d = datastores.get(id);
    return d === undefined ? [] : [d];
  });
  const chosen = choices.find((d) => d.id === dsId);

  return (
    <div aria-label="Choisir un ISO" style={{ marginBottom: 8 }}>
      {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
      {visible === null && error === null && <div>Lecture des datastores…</div>}
      {visible !== null && choices.length === 0 && (
        <div style={{ color: "var(--textColorSecondary)" }}>Aucun datastore visible par l’hôte</div>
      )}
      {choices.length > 0 && (
        <label style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 8 }}>
          Datastore
          <select value={dsId} onChange={(e) => setDsId(e.target.value)}>
            <option value="">Choisir un datastore</option>
            {choices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {chosen !== undefined && (
        <DatastoreBrowser key={chosen.id} ipc={ipc} hostId={hostId} ds={chosen} onPick={onPick} />
      )}
    </div>
  );
}
