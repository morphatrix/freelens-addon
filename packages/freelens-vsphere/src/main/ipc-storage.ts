import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { IPC } from "../common/types";
import {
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

import type { DsListing, TransferStart } from "../common/types";
import type { VimCaller } from "./vim/inventory";
import type { TransferEndpoint, TransferManager, TransferOwner } from "./vim/transfer";

const CHANGED = "hote modifie pendant l operation";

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
  /** The same on as the other handlers, with the sender webContents first. */
  onFrom: (ch: string, fn: (owner: TransferOwner | undefined, ...a: any[]) => unknown) => void;
}

type StorageSession = Pick<VimCaller, "call" | "serviceContent" | "sessionKey"> & {
  transferCookie?: () => string | undefined;
};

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
    const ds = await withDatacenter(s, await fetchDatastore(s, dsId));
    if (holdsRegisteredVm(await registeredVmFiles(s, dsId), ds.name, rel)) {
      throw new Error("suppression refusee: une VM enregistree utilise ce fichier ou ce dossier");
    }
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

  onFrom(
    IPC.dsUpload,
    async (
      owner: TransferOwner | undefined,
      hostId: string,
      dsId: string,
      dirPath: string,
      overwrite?: boolean,
    ): Promise<TransferStart | null> => {
      const o = need(owner);
      knownHost(hostId);
      const dir = relPathOf(dirPath, { allowRoot: true });
      const { s, ds, dcPath } = await prepare(hostId, dsId);
      const before = await pair(hostId);
      if (before.s !== s) throw new Error(CHANGED);
      const local = await dialogs.open(o);
      if (!local) return null;
      const name = basename(local);
      const rel = relPathOf(dir === "" ? name : `${dir}/${name}`, { allowRoot: false });
      const st = statSync(local, { throwIfNoEntry: false });
      if (!st?.isFile()) throw new Error("le fichier local n est pas un fichier");
      const listing = await browseDatastore(s, ds, dir);
      if (overwrite !== true) {
        if (listing.entries.some((e) => e.name === name)) throw new Error(`un fichier nomme ${name} existe deja`);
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
    },
  );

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
