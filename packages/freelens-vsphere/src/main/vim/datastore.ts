import { moRefType } from "../../common/inventory";
import { isMoRef, isTaskRef } from "../../common/validate";
import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";
import { fetchPropNodes, fetchProps } from "./props";

import type { DsEntry, DsEntryKind, DsListing } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

export const MAX_DS_ENTRIES = 2000;
const MAX_SEGMENT = 255;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_PARENT_HOPS = 16;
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
    if (
      seg.length < 1 ||
      seg.length > MAX_SEGMENT ||
      seg === "." ||
      seg === ".." ||
      seg.includes("\\") ||
      CONTROL.test(seg)
    ) {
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
  datacenter: string;
}

/** Name, browser and datacenter of a datastore, all read from vCenter. */
export async function fetchDatastore(s: VimCaller, dsId: unknown): Promise<DatastoreInfo> {
  if (!isMoRef(dsId) || moRefType(dsId) !== "Datastore") throw new Error("identifiant de datastore invalide");
  const props = await fetchProps(s, "Datastore", dsId, ["name", "browser", "parent"]);
  const name = props.get("name");
  const browser = props.get("browser");
  let parent = props.get("parent");
  if (!name || name.includes("]") || CONTROL.test(name)) throw new Error("datastore introuvable");
  if (!browser || !/^[A-Za-z0-9_.:-]{1,80}$/.test(browser)) {
    throw new Error("navigateur de datastore introuvable");
  }
  for (let hop = 0; parent && hop < MAX_PARENT_HOPS; hop++) {
    const type = isMoRef(parent) ? moRefType(parent) : undefined;
    if (type === "Datacenter") return { name, browser, datacenter: parent };
    if (type !== "Folder") break;
    parent = (await fetchProps(s, "Folder", parent, ["parent"])).get("parent");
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
      `<searchSpec><details><fileType>true</fileType><fileSize>true</fileSize><fileOwner>false</fileOwner>` +
      `<modification>true</modification></details><sortFoldersFirst>true</sortFoldersFirst></searchSpec>` +
      `</SearchDatastore_Task>`,
  );
  const ref = child(resp, "returnval")?.text?.trim();
  if (!isTaskRef(ref)) throw new Error("reponse inattendue du vCenter");
  return parseSearchResults(await waitTaskResult(s, ref, opt), rel);
}

/** Paths ([ds] folder/x.vmx) of the registered VMs that have files on this datastore. */
export async function registeredVmxPaths(s: VimCaller, dsId: string): Promise<string[]> {
  const vms = (await fetchPropNodes(s, "Datastore", dsId, ["vm"])).get("vm");
  const refs = vms ? children(vms, "ManagedObjectReference").map((n) => n.text.trim()) : [];
  const ids = refs.filter((r) => isMoRef(r) && moRefType(r) === "VirtualMachine");
  if (ids.length === 0) return [];
  const specSet =
    `<specSet>${propSet("VirtualMachine", ["config.files.vmPathName"])}` +
    ids
      .map((id) => `<objectSet><obj type="VirtualMachine">${xmlEscape(id)}</obj><skip>false</skip></objectSet>`)
      .join("") +
    `</specSet>`;
  const out: string[] = [];
  for (const o of await retrieveAll(s, specSet)) {
    for (const ps of children(o, "propSet")) {
      const v = child(ps, "val")?.text.trim();
      if (text(ps, "name") === "config.files.vmPathName" && v) out.push(v);
    }
  }
  return out;
}

/** True when a registered VM keeps its .vmx at the target (the file) or below it (a folder). */
export const holdsRegisteredVm = (vmx: string[], dsName: string, rel: string): boolean => {
  const target = dsPathOf(dsName, rel);
  return vmx.some((p) => p === target || p.startsWith(`${target}/`));
};

const fileManager = async (s: VimCaller): Promise<string> =>
  `<_this type="FileManager">${xmlEscape((await s.serviceContent()).fileManager)}</_this>`;

const datacenterOf = (ds: DatastoreInfo): string =>
  `<datacenter type="Datacenter">${xmlEscape(ds.datacenter)}</datacenter>`;

export async function makeDirectory(s: VimCaller, ds: DatastoreInfo, rel: string): Promise<void> {
  await s.call(
    `<MakeDirectory>${await fileManager(s)}<name>${xmlEscape(dsPathOf(ds.name, rel))}</name>${datacenterOf(ds)}` +
      `<createParentDirectories>false</createParentDirectories></MakeDirectory>`,
  );
}

/** Returns the task reference; the caller has already refused the folders of registered VMs. */
export async function deleteDatastoreFile(s: VimCaller, ds: DatastoreInfo, rel: string): Promise<string> {
  const resp = await s.call(
    `<DeleteDatastoreFile_Task>${await fileManager(s)}<name>${xmlEscape(dsPathOf(ds.name, rel))}</name>${datacenterOf(ds)}` +
      `</DeleteDatastoreFile_Task>`,
  );
  const ref = child(resp, "returnval")?.text?.trim();
  if (!isTaskRef(ref)) throw new Error("reponse inattendue du vCenter");
  return ref;
}
