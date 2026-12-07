import { moRefType } from "../../common/inventory";
import { isDsSegment, isMoRef, isTaskRef } from "../../common/validate";
import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";
import { fetchPropNodes, fetchProps } from "./props";

import type { DsEntry, DsEntryKind, DsListing } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

export const MAX_DS_ENTRIES = 2000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_PARENT_HOPS = 16;
const STORAGE_POD = /^group-p\d+$/;

const POLL_INTERVAL_MS = 300;
const POLL_TIMEOUT_MS = 60_000;

/** What the renderer names: a folder or file relative to the datastore root, segments joined by "/". Empty is the root. */
export function relPathOf(v: unknown, { allowRoot }: { allowRoot: boolean }): string {
  if (typeof v !== "string") throw new Error("chemin de datastore invalide");
  const trimmed = v.endsWith("/") ? v.slice(0, -1) : v;
  if (trimmed === "") {
    if (!allowRoot) throw new Error("chemin de datastore invalide");
    return "";
  }
  if (trimmed.startsWith("[")) throw new Error("chemin de datastore invalide");
  for (const seg of trimmed.split("/")) {
    if (!isDsSegment(seg)) {
      throw new Error("chemin de datastore invalide");
    }
  }
  return trimmed;
}

/** The vSphere form of a path: [name] relative/path. */
export const dsPathOf = (dsName: string, rel: string): string => (rel === "" ? `[${dsName}]` : `[${dsName}] ${rel}`);

export interface DatastoreInfo {
  /** Name read from vCenter, never from the renderer. */
  name: string;
  browser: string;
  /** First parent: a Folder, a StoragePod or the Datacenter. */
  parent: string | undefined;
  /** summary.type: VMFS, NFS, vsan, VVOL... Absent when vCenter does not answer it. */
  type?: string;
}

export interface DatastoreInDc extends DatastoreInfo {
  datacenter: string;
}

/** Name and browser of a datastore, read from vCenter: all that browsing needs. */
export async function fetchDatastore(s: VimCaller, dsId: unknown): Promise<DatastoreInfo> {
  if (!isMoRef(dsId) || moRefType(dsId) !== "Datastore") throw new Error("identifiant de datastore invalide");
  const props = await fetchProps(s, "Datastore", dsId, ["name", "browser", "parent", "summary.type"]);
  const name = props.get("name");
  const browser = props.get("browser");
  if (!name || name.includes("]") || CONTROL.test(name)) throw new Error("datastore introuvable");
  if (!browser || !/^[A-Za-z0-9_.:-]{1,80}$/.test(browser)) {
    throw new Error("navigateur de datastore introuvable");
  }
  return { name, browser, parent: props.get("parent"), type: props.get("summary.type") };
}

/** Datacenter above the datastore, through folders and datastore clusters (StoragePod); needed by the file actions only. */
export async function withDatacenter(s: VimCaller, ds: DatastoreInfo): Promise<DatastoreInDc> {
  let parent = ds.parent;
  for (let hop = 0; parent && hop < MAX_PARENT_HOPS; hop++) {
    if (!isMoRef(parent)) break;
    if (moRefType(parent) === "Datacenter") return { ...ds, datacenter: parent };
    const type = STORAGE_POD.test(parent) ? "StoragePod" : moRefType(parent) === "Folder" ? "Folder" : undefined;
    if (!type) break;
    parent = (await fetchProps(s, type, parent, ["parent"])).get("parent");
  }
  throw new Error("datacenter du datastore introuvable");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface WaitOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

/** Polls a task until success or error and returns its info.result node. Reads only, the task stays out of the panel. */
export async function waitTaskResult(s: VimCaller, ref: string, opt: WaitOptions = {}): Promise<XmlNode | undefined> {
  if (!isTaskRef(ref)) throw new Error("identifiant de tache invalide");
  const interval = opt.intervalMs ?? POLL_INTERVAL_MS;
  const deadline = Date.now() + (opt.timeoutMs ?? POLL_TIMEOUT_MS);
  for (;;) {
    const p = await fetchPropNodes(s, "Task", ref, ["info.state", "info.result", "info.error"]);
    const state = p.get("info.state")?.text.trim();
    if (state === "success") return p.get("info.result");
    if (state === "error") {
      const msg = (() => {
        const e = p.get("info.error");
        const m = e && (text(e, "localizedMessage") ?? text(e, "faultstring"));
        return (m?.trim() || e?.attrs.xsiType) ?? "erreur";
      })();
      throw new Error(`echec vCenter: ${msg.replace(CONTROL, " ").slice(0, 200)}`);
    }
    if (Date.now() >= deadline) throw new Error("delai depasse en attendant vCenter");
    await sleep(interval);
  }
}

const kindOf = (xsiType: string | undefined, name: string): DsEntryKind => {
  switch (xsiType?.replace(/^.*:/, "")) {
    case "FolderFileInfo":
      return "folder";
    case "IsoImageFileInfo":
      return "iso";
    case "VmDiskFileInfo":
      return "vmdk";
    case "VmConfigFileInfo":
      return "vmx";
    case "FileInfo":
    case undefined:
      return /\.iso$/i.test(name) ? "iso" : "file";
    default:
      return /\.iso$/i.test(name) ? "iso" : "other";
  }
};

/** Parses a HostDatastoreBrowserSearchResults; folder is the relative path of the browsed folder. */
export function parseSearchResults(result: XmlNode | undefined, folder: string): DsListing {
  const files = result ? children(result, "file") : [];
  const entries: DsEntry[] = [];
  for (const f of files.slice(0, MAX_DS_ENTRIES)) {
    const name = text(f, "path")?.trim();
    if (!name || name.includes("/") || name === "." || name === "..") continue;
    const kind = kindOf(f.attrs.xsiType, name);
    const entry: DsEntry = { name, path: folder === "" ? name : `${folder}/${name}`, kind };
    const size = Number(text(f, "fileSize"));
    if (kind !== "folder" && text(f, "fileSize") !== undefined && Number.isFinite(size) && size >= 0) {
      entry.size = size;
    }
    const modified = text(f, "modification")?.trim();
    if (modified) entry.modified = modified;
    entries.push(entry);
  }
  return { entries, truncated: files.length > MAX_DS_ENTRIES };
}

/** One level of a datastore folder through SearchDatastore_Task. */
export async function browseDatastore(
  s: VimCaller,
  ds: DatastoreInfo,
  rel: string,
  opt?: WaitOptions,
): Promise<DsListing> {
  const resp = await s.call(
    `<SearchDatastore_Task><_this type="HostDatastoreBrowser">${xmlEscape(ds.browser)}</_this>` +
      `<datastorePath>${xmlEscape(dsPathOf(ds.name, rel))}</datastorePath>` +
      `<searchSpec><details><fileType>true</fileType><fileSize>true</fileSize><modification>true</modification>` +
      `<fileOwner>false</fileOwner></details><sortFoldersFirst>true</sortFoldersFirst></searchSpec>` +
      `</SearchDatastore_Task>`,
  );
  const ref = child(resp, "returnval")?.text?.trim();
  if (!isTaskRef(ref)) throw new Error("reponse inattendue du vCenter");
  return parseSearchResults(await waitTaskResult(s, ref, opt), rel);
}

/**
 * Every file of the registered VMs of this datastore: the .vmx (config.files.vmPathName) and the layoutEx files
 * (disk descriptors and extents, nvram, logs...), names as [ds] path. Fails closed: a VM that does not answer both
 * properties (orphaned, inaccessible) makes the whole read fail.
 */
export async function registeredVmFiles(s: VimCaller, dsId: string): Promise<string[]> {
  const dsSpec =
    `<specSet>${propSet("Datastore", ["vm"])}` +
    `<objectSet><obj type="Datastore">${xmlEscape(dsId)}</obj><skip>false</skip></objectSet></specSet>`;
  let vms: XmlNode | undefined;
  // An empty list is omitted by vCenter; a missingSet is a refused read (permission): fail closed.
  for (const o of await retrieveAll(s, dsSpec)) {
    if (children(o, "missingSet").length > 0)
      throw new Error("suppression refusee: liste des VM du datastore illisible");
    for (const ps of children(o, "propSet")) if (text(ps, "name") === "vm") vms = child(ps, "val");
  }
  const refs = vms ? children(vms, "ManagedObjectReference").map((n) => n.text.trim()) : [];
  const ids = refs.filter((r) => isMoRef(r) && moRefType(r) === "VirtualMachine");
  if (ids.length !== refs.length) throw new Error("liste des VM du datastore invalide");
  if (ids.length === 0) return [];
  const specSet =
    `<specSet>${propSet("VirtualMachine", ["config.files.vmPathName", "layoutEx.file", "config.hardware.device"])}` +
    ids
      .map((id) => `<objectSet><obj type="VirtualMachine">${xmlEscape(id)}</obj><skip>false</skip></objectSet>`)
      .join("") +
    `</specSet>`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const o of await retrieveAll(s, specSet)) {
    const id = child(o, "obj")?.text.trim() ?? "";
    let vmx = false;
    let layout = 0;
    for (const ps of children(o, "propSet")) {
      const val = child(ps, "val");
      if (!val) continue;
      const name = text(ps, "name");
      if (name === "config.files.vmPathName" && val.text.trim()) {
        out.push(val.text.trim());
        vmx = true;
      } else if (name === "config.hardware.device") {
        // Mounted ISOs are not in layoutEx.
        for (const d of val.children) {
          const b = child(d, "backing");
          const iso =
            b && b.attrs.xsiType?.replace(/^.*:/, "") === "VirtualCdromIsoBackingInfo"
              ? text(b, "fileName")
              : undefined;
          if (iso?.trim()) out.push(iso.trim());
        }
      } else if (name === "layoutEx.file") {
        for (const f of val.children) {
          const n = text(f, "name")?.trim();
          if (n) {
            out.push(n);
            layout++;
          }
        }
      }
    }
    if (!vmx || layout === 0) throw new Error("suppression refusee: fichiers d une VM du datastore illisibles");
    seen.add(id);
  }
  if (ids.some((id) => !seen.has(id)))
    throw new Error("suppression refusee: fichiers d une VM du datastore illisibles");
  return out;
}

const norm = (v: string): string => v.normalize("NFC").toLowerCase();

/** True when the target is, or is an ancestor folder of, a file of a registered VM (case and Unicode form ignored). */
export const holdsRegisteredVm = (files: string[], dsName: string, rel: string): boolean => {
  const target = norm(dsPathOf(dsName, rel));
  return files.some((p) => {
    const f = norm(p);
    return f === target || f.startsWith(`${target}/`);
  });
};

/**
 * vSAN and vVol name a VM folder by namespace UUID in vmPathName and layoutEx, so holdsRegisteredVm cannot match the
 * friendly folder names the browser lists. Fails closed there: no folder at the root, no folder holding a .vmx.
 */
export async function assertDeletableOnNamespaceDatastore(s: VimCaller, ds: DatastoreInfo, rel: string): Promise<void> {
  if (!/^(vsan|vvol)$/i.test(ds.type ?? "")) return;
  const refuse = () => {
    throw new Error("suppression de dossier de VM refusee sur un datastore vSAN ou vVol");
  };
  const cut = rel.lastIndexOf("/");
  const parent = await browseDatastore(s, ds, cut < 0 ? "" : rel.slice(0, cut));
  const entry = parent.entries.find((e) => e.name === rel.slice(cut + 1));
  if (!entry) {
    if (parent.truncated) refuse();
    return;
  }
  if (entry.kind !== "folder") return;
  if (cut < 0) refuse();
  const inside = await browseDatastore(s, ds, rel);
  if (inside.truncated || inside.entries.some((e) => e.kind === "vmx" || /\.vmx$/i.test(e.name))) refuse();
}

const fileManager = async (s: VimCaller): Promise<string> => {
  const fm = (await s.serviceContent()).fileManager;
  if (!fm) throw new Error("gestionnaire de fichiers indisponible sur ce serveur");
  return `<_this type="FileManager">${xmlEscape(fm)}</_this>`;
};

const datacenterOf = (ds: DatastoreInDc): string =>
  `<datacenter type="Datacenter">${xmlEscape(ds.datacenter)}</datacenter>`;

export async function makeDirectory(s: VimCaller, ds: DatastoreInDc, rel: string): Promise<void> {
  await s.call(
    `<MakeDirectory>${await fileManager(s)}<name>${xmlEscape(dsPathOf(ds.name, rel))}</name>${datacenterOf(ds)}` +
      `<createParentDirectories>false</createParentDirectories></MakeDirectory>`,
  );
}

/** Returns the task reference; the caller has already refused the folders of registered VMs. */
export async function deleteDatastoreFile(s: VimCaller, ds: DatastoreInDc, rel: string): Promise<string> {
  const resp = await s.call(
    `<DeleteDatastoreFile_Task>${await fileManager(s)}<name>${xmlEscape(dsPathOf(ds.name, rel))}</name>${datacenterOf(ds)}` +
      `</DeleteDatastoreFile_Task>`,
  );
  const ref = child(resp, "returnval")?.text?.trim();
  if (!isTaskRef(ref)) throw new Error("reponse inattendue du vCenter");
  return ref;
}
