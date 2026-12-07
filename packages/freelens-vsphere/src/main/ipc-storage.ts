import { IPC } from "../common/types";
import {
  browseDatastore,
  deleteDatastoreFile,
  fetchDatastore,
  holdsRegisteredVm,
  makeDirectory,
  registeredVmxPaths,
  relPathOf,
} from "./vim/datastore";

import type { DsListing } from "../common/types";
import type { VimCaller } from "./vim/inventory";

export interface StorageDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
}

/** Datastore name, browser and datacenter come from vCenter; the renderer only gives the datastore id and a relative path. */
export function registerStorageHandlers(deps: StorageDeps): void {
  const { on, knownHost, sessions } = deps;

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
    await makeDirectory(s, await fetchDatastore(s, dsId), rel);
  });

  on(IPC.dsDelete, async (hostId: string, dsId: string, path: string): Promise<string> => {
    knownHost(hostId);
    const rel = relPathOf(path, { allowRoot: false });
    const s = await sessions.get(hostId);
    const ds = await fetchDatastore(s, dsId);
    if (holdsRegisteredVm(await registeredVmxPaths(s, dsId), ds.name, rel)) {
      throw new Error("suppression refusee: une VM enregistree utilise ce dossier");
    }
    return deleteDatastoreFile(s, ds, rel);
  });
}
