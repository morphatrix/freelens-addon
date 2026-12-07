import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { IPC } from "../common/types";
import {
  assertDeletableOnNamespaceDatastore,
  browseDatastore,
  deleteDatastoreFile,
  fetchDatastore,
  holdsRegisteredVm,
  makeDirectory,
  registeredVmFiles,
  relPathOf,
  withDatacenter,
} from "./vim/datastore";
import { datacenterPath, EXPIRED, transferPath } from "./vim/transfer";

import type { DsListing, TransferStart, UploadConflict } from "../common/types";
import type { VimCaller } from "./vim/inventory";
import type { TransferEndpoint, TransferManager, TransferOwner } from "./vim/transfer";

const PENDING_TTL_MS = 2 * 60_000;
const MAX_PENDING = 8;
const CHANGED = "hote modifie pendant l operation";
/** Extents and sidecars of a VM: the listing hides the extents, so an overwrite would never be confirmed. */
const VM_RESERVED_NAME = /(-(flat|delta|sesparse|ctk|rdmp?)\.vmdk|\.(vmx|vmsd|vmxf|nvram))$/i;

/** File dialogs, in main: the renderer never gives a local path. Each returns undefined when the user cancels. */
export interface TransferDialogs {
  open(owner: TransferOwner): Promise<string | undefined>;
  save(owner: TransferOwner, defaultName: string): Promise<string | undefined>;
}

export interface StorageTransfers {
  manager: Pick<TransferManager, "start" | "cancel">;
  dialogs: TransferDialogs;
  endpoint: (hostId: string) => TransferEndpoint;
  newId?: () => string;
  now?: () => number;
  /** The same on as the other handlers, with the sender webContents first. */
  onFrom: (ch: string, fn: (owner: TransferOwner | undefined, ...a: any[]) => unknown) => void;
}

type StorageSession = Pick<VimCaller, "call" | "serviceContent" | "sessionKey"> & {
  transferCookie?: () => string | undefined;
};

type Pair = { s: StorageSession; ep: TransferEndpoint };

export interface StorageDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<StorageSession> };
  transfers?: StorageTransfers;
}

/** Datastore name, browser and datacenter come from vCenter; the renderer only gives the datastore id and a relative path. */
export function registerStorageHandlers(deps: StorageDeps): void {
  const { on, knownHost, sessions, transfers } = deps;

  on(IPC.dsBrowse, async (hostId: string, dsId: string, path: string): Promise<DsListing> => {
    knownHost(hostId);
    const rel = relPathOf(path, { allowRoot: true });
    const s = await sessions.get(hostId);
    return browseDatastore(s, await fetchDatastore(s, dsId), rel);
  });

  on(IPC.dsMkdir, async (hostId: string, dsId: string, path: string): Promise<void> => {
    knownHost(hostId);
    const rel = relPathOf(path, { allowRoot: false });
    const s = await sessions.get(hostId);
    await makeDirectory(s, await withDatacenter(s, await fetchDatastore(s, dsId)), rel);
  });

  on(IPC.dsDelete, async (hostId: string, dsId: string, path: string): Promise<string> => {
    knownHost(hostId);
    const rel = relPathOf(path, { allowRoot: false });
    const s = await sessions.get(hostId);
    if (rel.startsWith(".")) throw new Error("suppression refusee: dossier systeme du datastore");
    const ds = await withDatacenter(s, await fetchDatastore(s, dsId));
    if (holdsRegisteredVm(await registeredVmFiles(s, dsId), ds.name, rel)) {
      throw new Error("suppression refusee: une VM enregistree utilise ce fichier ou ce dossier");
    }
    await assertDeletableOnNamespaceDatastore(s, ds, rel);
    return deleteDatastoreFile(s, ds, rel);
  });
  if (!transfers) return;
  const { manager, dialogs, endpoint, onFrom } = transfers;
  const newId = transfers.newId ?? randomUUID;
  const need = (owner: TransferOwner | undefined): TransferOwner => {
    if (!owner) throw new Error("appelant inconnu");
    return owner;
  };
  const prepare = async (hostId: string, dsId: string) => {
    const s = await sessions.get(hostId);
    const ds = await withDatacenter(s, await fetchDatastore(s, dsId));
    const dcPath = await datacenterPath(s, ds.datacenter);
    return { s, ds, dcPath };
  };
  /** Session and endpoint read together: a host edited meanwhile must never get another host's cookie. */
  const pair = async (hostId: string) => {
    const s = await sessions.get(hostId);
    return { s, ep: endpoint(hostId) };
  };
  const samePair = (a: Awaited<ReturnType<typeof pair>>, b: Awaited<ReturnType<typeof pair>>): boolean =>
    a.s === b.s && JSON.stringify(a.ep) === JSON.stringify(b.ep);
  const cookieOf = (s: StorageSession): string => {
    const c = s.transferCookie?.();
    if (!c) throw new Error(EXPIRED);
    return c;
  };

  const now = transfers.now ?? Date.now;
  /** Local files chosen for an upload whose name exists: one-time, bound to the view, host, datastore and folder. */
  const pending = new Map<
    string,
    { owner: TransferOwner; hostId: string; dsId: string; dir: string; local: string; at: number; before: Pair }
  >();
  const sweep = () => {
    const t = now();
    for (const [k, v] of pending) if (t - v.at > PENDING_TTL_MS) pending.delete(k);
    while (pending.size >= MAX_PENDING) {
      const first = pending.keys().next();
      if (first.done) break;
      pending.delete(first.value);
    }
  };
  const startUpload = async (
    o: TransferOwner,
    hostId: string,
    dsId: string,
    dir: string,
    local: string,
    before: Pair,
    checkName: boolean,
  ): Promise<TransferStart | UploadConflict> => {
    const { s, ds, dcPath } = await prepare(hostId, dsId);
    if (before.s !== s) throw new Error(CHANGED);
    const name = basename(local);
    const rel = relPathOf(dir === "" ? name : `${dir}/${name}`, { allowRoot: false });
    const st = statSync(local, { throwIfNoEntry: false });
    if (!st?.isFile()) throw new Error("le fichier local n est pas un fichier");
    if (VM_RESERVED_NAME.test(name)) throw new Error("nom de fichier reserve aux VM");
    if (holdsRegisteredVm(await registeredVmFiles(s, dsId), ds.name, rel)) {
      throw new Error("televersement refuse: une VM enregistree utilise ce fichier");
    }
    if (checkName) {
      const listing = await browseDatastore(s, ds, dir);
      const same = listing.entries.find((e) => e.name === name);
      if (same?.kind === "folder") throw new Error("un dossier porte deja ce nom");
      if (same) {
        sweep();
        const token = newId();
        pending.set(token, { owner: o, hostId, dsId, dir, local, at: now(), before });
        return { exists: name, token };
      }
      if (listing.truncated) throw new Error("dossier trop volumineux pour verifier l existence du fichier");
    }
    const after = await pair(hostId);
    if (!samePair(before, after)) throw new Error(CHANGED);
    const id = newId();
    manager.start({
      id,
      name,
      hostId,
      owner: o,
      endpoint: after.ep,
      cookie: cookieOf(after.s),
      path: transferPath(rel, dcPath, ds.name),
      method: "PUT",
      localPath: local,
      size: st.size,
    });
    return { id, name };
  };

  onFrom(
    IPC.dsUpload,
    async (
      owner: TransferOwner | undefined,
      hostId: string,
      dsId: string,
      dirPath: string,
    ): Promise<TransferStart | UploadConflict | null> => {
      const o = need(owner);
      knownHost(hostId);
      const dir = relPathOf(dirPath, { allowRoot: true });
      const { s } = await prepare(hostId, dsId);
      const before = await pair(hostId);
      if (before.s !== s) throw new Error(CHANGED);
      const local = await dialogs.open(o);
      if (!local) return null;
      return startUpload(o, hostId, dsId, dir, local, before, true);
    },
  );

  onFrom(IPC.dsUploadConfirm, async (owner: TransferOwner | undefined, token: unknown): Promise<TransferStart> => {
    const o = need(owner);
    const p = typeof token === "string" ? pending.get(token) : undefined;
    // One time: taken out before anything is awaited.
    if (typeof token === "string") pending.delete(token);
    if (!p || p.owner !== o || now() - p.at > PENDING_TTL_MS) throw new Error("confirmation expiree");
    knownHost(p.hostId);
    const before = await pair(p.hostId);
    if (!samePair(p.before, before)) throw new Error(CHANGED);
    const res = await startUpload(o, p.hostId, p.dsId, p.dir, p.local, before, false);
    if ("exists" in res) throw new Error("confirmation expiree");
    return res;
  });

  onFrom(IPC.dsUploadDiscard, (owner: TransferOwner | undefined, token: unknown) => {
    if (typeof token !== "string") return;
    if (pending.get(token)?.owner === owner) pending.delete(token);
  });

  onFrom(
    IPC.dsDownload,
    async (
      owner: TransferOwner | undefined,
      hostId: string,
      dsId: string,
      path: string,
    ): Promise<TransferStart | null> => {
      const o = need(owner);
      knownHost(hostId);
      const rel = relPathOf(path, { allowRoot: false });
      const { s, ds, dcPath } = await prepare(hostId, dsId);
      const cut = rel.lastIndexOf("/");
      const name = rel.slice(cut + 1);
      const entry = (await browseDatastore(s, ds, cut < 0 ? "" : rel.slice(0, cut))).entries.find(
        (e) => e.name === name,
      );
      if (!entry) throw new Error("fichier introuvable");
      if (entry.kind === "folder") throw new Error("un dossier ne se telecharge pas");
      const before = await pair(hostId);
      if (before.s !== s) throw new Error(CHANGED);
      const dest = await dialogs.save(o, name);
      if (!dest) return null;
      const after = await pair(hostId);
      if (!samePair(before, after)) throw new Error(CHANGED);
      const id = newId();
      manager.start({
        id,
        name,
        hostId,
        owner: o,
        endpoint: after.ep,
        cookie: cookieOf(after.s),
        path: transferPath(rel, dcPath, ds.name),
        method: "GET",
        localPath: dest,
      });
      return { id, name };
    },
  );

  onFrom(IPC.transferCancel, (owner: TransferOwner | undefined, id: string) => {
    if (typeof id === "string") manager.cancel(id, owner);
  });
}
