import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import { basename } from "node:path";
import { IPC_STORAGE } from "../common/ipc-storage";
import { checkNetDelete, checkNetDraft, netDeletes, netParams, parseNetwork } from "../common/network";
import { configReferences, parseAplinfo, parseContent } from "../common/storage-content";
import { isNodeName, isStorageName } from "../common/validate";

import type { DownloadUrlRequest, IsoPick, NetListResult, UploadProgress, UrlMetadata } from "../common/ipc-storage";
import type { AplEntry, StorageItem } from "../common/storage-content";
import type { PveTransport } from "./pve/client";

export interface PickedFile {
  path: string;
  size: number;
}

export interface StorageDeps {
  knownHost: (id: unknown) => string;
  nodeRef: (hostId: unknown, node: unknown) => { hostId: string; base: string };
  expectUpid: (upid: unknown) => string;
  transport: (hostId: string) => Promise<PveTransport>;
  emit: (channel: string, ...args: unknown[]) => void;
  /** Opens the native file dialog; null when the user cancels. */
  pickFile?: () => Promise<PickedFile | null>;
  now?: () => number;
  /** Configured address of a host (name or IP), for the network warning. */
  hostAddress?: (hostId: string) => string | undefined;
  /** Resolves a name to its addresses; defaults to dns.lookup. */
  lookup?: (name: string) => Promise<string[]>;
}

const LOOKUP_TIMEOUT_MS = 3000;

const defaultLookup = async (name: string): Promise<string[]> =>
  (await dnsLookup(name, { all: true })).map((a) => a.address);

/** IPs of a host address: a literal as is (brackets and zone stripped), a name through the resolver. Never throws. */
export async function resolveHostIps(
  address: string | undefined,
  lookup: (name: string) => Promise<string[]> = defaultLookup,
): Promise<string[]> {
  if (address === undefined) return [];
  const a = address.trim().replace(/^\[|\]$/g, "");
  if (a === "") return [];
  if (isIP(a) !== 0) return [a];
  const bare = a.split("%")[0] ?? "";
  if (isIP(bare) === 6) return [bare];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), LOOKUP_TIMEOUT_MS);
    });
    return [...new Set(await Promise.race([lookup(a), timeout]))];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

const VOLID = /^[A-Za-z][A-Za-z0-9_.-]{0,99}:(iso|vztmpl|backup|images|rootdir|snippets|import)?\/?[A-Za-z0-9_.+/-]+$/;
const FILENAME = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,250}$/;
const UPLOAD_ID = /^[A-Za-z0-9-]{8,64}$/;
const URL_RE = /^https?:\/\/[^\s\u0000-\u001F\u007F-\u009F]+$/;
const HEX = /^[0-9a-fA-F]{32,128}$/;
const ALGORITHMS: readonly string[] = ["md5", "sha1", "sha224", "sha256", "sha384", "sha512"];
const CONTENTS: readonly string[] = ["iso", "vztmpl", "backup", "images", "rootdir", "snippets", "import"];
const SCAN_CONCURRENCY = 8;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 250;
const URL_MAX = 2048;
const IMAGE_NAME = /\.(iso|img)$/i;
const TEMPLATE_NAME = /\.tar\.(gz|xz|zst|bz2)$/i;

const FS_CODES: readonly string[] = ["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "EMFILE", "EIO"];

/** True for a local file error: an fs error code, a path property, or a message quoting the local path. */
function isLocalFileError(e: unknown, path: string): boolean {
  if (!(e instanceof Error)) return false;
  const x = e as Error & { code?: unknown; path?: unknown };
  if (typeof x.code === "string" && FS_CODES.includes(x.code)) return true;
  if (typeof x.path === "string") return true;
  return e.message.includes(path);
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/** Default picker: the native dialog of the main process, opened only when called. */
async function electronPick(): Promise<PickedFile | null> {
  const { dialog } = await import("electron");
  const res = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [{ name: "Images disque", extensions: ["iso", "img"] }],
  });
  const path = res.filePaths[0];
  if (res.canceled || path === undefined) return null;
  try {
    const st = await stat(path);
    if (!st.isFile()) throw new Error("fichier introuvable");
    return { path, size: st.size };
  } catch {
    throw new Error("fichier introuvable");
  }
}

export function registerStorageHandlers(
  on: (ch: string, fn: (...a: any[]) => unknown) => void,
  deps: StorageDeps,
): void {
  const { nodeRef, expectUpid, transport, emit } = deps;
  const now = deps.now ?? Date.now;
  const pick = deps.pickFile ?? electronPick;
  const files = new Map<string, { path: string; name: string; size: number; expires: number }>();
  const uploads = new Map<string, AbortController>();

  const storageName = (s: unknown): string => {
    if (!isStorageName(s)) throw new Error("stockage invalide");
    return s;
  };
  const contentKind = (c: unknown): string => {
    if (typeof c !== "string" || !CONTENTS.includes(c)) throw new Error("contenu invalide");
    return c;
  };
  const volidOf = (v: unknown, storage: string): string => {
    if (typeof v !== "string" || !VOLID.test(v) || v.includes("..") || !v.startsWith(`${storage}:`)) {
      throw new Error("volid invalide");
    }
    return v;
  };
  const urlOf = (u: unknown): string => {
    if (typeof u !== "string" || u.length > URL_MAX || !URL_RE.test(u)) throw new Error("url invalide");
    // Credentials would end up in the PVE task log.
    const authority = u.slice(u.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
    if (authority.includes("@")) throw new Error("url invalide");
    return u;
  };
  const fileName = (n: unknown, kind: "iso" | "vztmpl"): string => {
    if (typeof n !== "string" || !FILENAME.test(n) || !(kind === "iso" ? IMAGE_NAME : TEMPLATE_NAME).test(n)) {
      throw new Error("nom de fichier invalide");
    }
    return n;
  };
  const sweep = () => {
    const t = now();
    for (const [k, v] of files) if (v.expires <= t) files.delete(k);
  };

  /**
   * Every guest of the cluster with its current configuration. Throws on any request or shape failure, so
   * callers fail closed. Snapshot sections and pending changes are not read.
   */
  const scanGuests = async (t: PveTransport): Promise<{ vmid: number; config: unknown }[]> => {
    const list = await t.request<unknown>("GET", "/cluster/resources", { type: "vm" });
    if (!Array.isArray(list)) throw new Error("reponse inattendue de Proxmox");
    const guests = list.map((g) => {
      if (
        !isObject(g) ||
        (g.type !== "qemu" && g.type !== "lxc") ||
        typeof g.vmid !== "number" ||
        !Number.isInteger(g.vmid) ||
        !isNodeName(g.node)
      ) {
        throw new Error("reponse inattendue de Proxmox");
      }
      return { type: g.type, node: g.node, vmid: g.vmid };
    });
    const out: { vmid: number; config: unknown }[] = new Array(guests.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < guests.length; i = next++) {
        const g = guests[i] as (typeof guests)[number];
        const config = await t.request<unknown>("GET", `/nodes/${g.node}/${g.type}/${g.vmid}/config`);
        if (!isObject(config) || Array.isArray(config)) throw new Error("reponse inattendue de Proxmox");
        out[i] = { vmid: g.vmid, config };
      }
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, guests.length) }, worker));
    return out;
  };

  /** Marks the iso and vztmpl volumes that a guest of the cluster references; any failure marks them unknown. */
  const annotateUsage = async (t: PveTransport, items: StorageItem[]): Promise<void> => {
    const media = items.filter((i) => i.content === "iso" || i.content === "vztmpl");
    if (media.length === 0) return;
    try {
      const configs = await scanGuests(t);
      for (const m of media) {
        m.usedBy = configs.filter((c) => configReferences(c.config, m.volid)).map((c) => c.vmid);
      }
    } catch {
      for (const m of media) m.usedUnknown = true;
    }
  };

  /**
   * Refuses the deletion of a volume that a guest uses. Content kind and vmid come from the storage listing,
   * never from the volid. Throws when the usage cannot be established.
   */
  const checkDeletable = async (t: PveTransport, base: string, storage: string, volid: string): Promise<void> => {
    let item: StorageItem | undefined;
    try {
      item = parseContent(await t.request<unknown>("GET", `${base}/storage/${storage}/content`)).find(
        (i) => i.volid === volid,
      );
    } catch {
      throw new Error("refuse : utilisation inconnue");
    }
    if (item === undefined) throw new Error("refuse : volume introuvable");
    if (item.content === "images" || item.content === "rootdir") {
      let guests: { vmid: number }[];
      try {
        guests = await scanGuests(t);
      } catch {
        throw new Error("refuse : utilisation inconnue");
      }
      if (item.vmid !== undefined && guests.some((g) => g.vmid === item.vmid)) {
        throw new Error(`refuse : disque de l invite ${item.vmid}`);
      }
    } else if (item.content === "iso" || item.content === "vztmpl") {
      let configs: { vmid: number; config: unknown }[];
      try {
        configs = await scanGuests(t);
      } catch {
        throw new Error("refuse : utilisation inconnue");
      }
      const users = configs.filter((c) => configReferences(c.config, volid)).map((c) => c.vmid);
      if (users.length > 0) throw new Error(`refuse : volume utilise par ${users.join(", ")}`);
    }
  };

  on(
    IPC_STORAGE.contentList,
    async (hostId: string, node: string, storage: string, content?: string): Promise<StorageItem[]> => {
      const r = nodeRef(hostId, node);
      const s = storageName(storage);
      const params = content === undefined ? undefined : { content: contentKind(content) };
      const t = await transport(r.hostId);
      const items = parseContent(await t.request<unknown>("GET", `${r.base}/storage/${s}/content`, params));
      await annotateUsage(t, items);
      return items;
    },
  );

  on(
    IPC_STORAGE.contentDelete,
    async (hostId: string, node: string, storage: string, volid: string): Promise<string | null> => {
      const r = nodeRef(hostId, node);
      const s = storageName(storage);
      const v = volidOf(volid, s);
      const t = await transport(r.hostId);
      await checkDeletable(t, r.base, s, v);
      const res = await t.request<unknown>("DELETE", `${r.base}/storage/${s}/content/${encodeURIComponent(v)}`);
      return res === null || res === undefined ? null : expectUpid(res);
    },
  );

  on(IPC_STORAGE.isoPick, async (): Promise<IsoPick | null> => {
    let file: PickedFile | null;
    try {
      file = await pick();
    } catch {
      throw new Error("fichier introuvable");
    }
    if (file === null) return null;
    const name = basename(file.path);
    if (!FILENAME.test(name) || !IMAGE_NAME.test(name)) throw new Error("nom de fichier invalide");
    sweep();
    const token = randomBytes(16).toString("hex");
    files.set(token, { path: file.path, name, size: file.size, expires: now() + TOKEN_TTL_MS });
    return { token, name, size: file.size };
  });

  on(
    IPC_STORAGE.isoUpload,
    async (hostId: string, node: string, storage: string, token: string, uploadId: string): Promise<string> => {
      const r = nodeRef(hostId, node);
      const s = storageName(storage);
      if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) throw new Error("identifiant d envoi invalide");
      if (uploads.has(uploadId)) throw new Error("envoi deja en cours");
      const entry = typeof token === "string" ? files.get(token) : undefined;
      // One upload per token: it is burned whether the upload succeeds or not.
      if (entry !== undefined) files.delete(token);
      if (entry === undefined || entry.expires <= now()) throw new Error("fichier introuvable");
      // Registered before the first await: a duplicate id or a cancel during the wait is handled.
      const ctl = new AbortController();
      uploads.set(uploadId, ctl);
      let last = Number.NEGATIVE_INFINITY;
      const send = (sent: number) => {
        const p: UploadProgress = { uploadId, sent, size: entry.size };
        emit(IPC_STORAGE.evUploadProgress, p);
      };
      try {
        const t = await transport(r.hostId);
        if (ctl.signal.aborted) throw new Error("envoi annule");
        const res = await t.upload(
          `${r.base}/storage/${s}/upload`,
          { content: "iso", filename: entry.name },
          { path: entry.path, name: entry.name, size: entry.size },
          (sent) => {
            const at = now();
            if (at - last < PROGRESS_INTERVAL_MS) return;
            last = at;
            send(sent);
          },
          ctl.signal,
        );
        const upid = expectUpid(res);
        send(entry.size);
        return upid;
      } catch (e) {
        if (isLocalFileError(e, entry.path)) throw new Error("fichier introuvable");
        throw e;
      } finally {
        uploads.delete(uploadId);
      }
    },
  );

  on(IPC_STORAGE.uploadCancel, (uploadId: string): void => {
    if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) throw new Error("identifiant d envoi invalide");
    uploads.get(uploadId)?.abort();
  });

  on(
    IPC_STORAGE.urlMetadata,
    async (hostId: string, node: string, url: string, verify?: boolean): Promise<UrlMetadata> => {
      const r = nodeRef(hostId, node);
      const u = urlOf(url);
      if (verify !== undefined && typeof verify !== "boolean") throw new Error("option invalide");
      const raw = await (await transport(r.hostId)).request<unknown>("GET", `${r.base}/query-url-metadata`, {
        url: u,
        "verify-certificates": verify === false ? 0 : 1,
      });
      const out: UrlMetadata = {};
      if (isObject(raw)) {
        if (typeof raw.filename === "string") out.filename = raw.filename;
        if (typeof raw.size === "number" && Number.isFinite(raw.size)) out.size = raw.size;
        if (typeof raw.mimetype === "string") out.mimetype = raw.mimetype;
      }
      return out;
    },
  );

  on(
    IPC_STORAGE.downloadUrl,
    async (hostId: string, node: string, storage: string, req: DownloadUrlRequest): Promise<string> => {
      const r = nodeRef(hostId, node);
      const s = storageName(storage);
      if (!isObject(req)) throw new Error("demande invalide");
      const url = urlOf(req.url);
      if (req.content !== "iso" && req.content !== "vztmpl") throw new Error("contenu invalide");
      const filename = fileName(req.filename, req.content);
      if (typeof req.verifyCertificates !== "boolean") throw new Error("option invalide");
      const params: Record<string, string | number> = {
        url,
        filename,
        content: req.content,
        "verify-certificates": req.verifyCertificates ? 1 : 0,
      };
      if (req.checksum !== undefined || req.algorithm !== undefined) {
        if (typeof req.checksum !== "string" || !HEX.test(req.checksum)) throw new Error("somme de controle invalide");
        if (req.algorithm === undefined) throw new Error("somme de controle invalide");
        if (typeof req.algorithm !== "string" || !ALGORITHMS.includes(req.algorithm))
          throw new Error("algorithme invalide");
        params.checksum = req.checksum;
        params["checksum-algorithm"] = req.algorithm;
      }
      return expectUpid(
        await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/storage/${s}/download-url`, params),
      );
    },
  );

  const listApl = async (hostId: string, base: string): Promise<AplEntry[]> =>
    parseAplinfo(await (await transport(hostId)).request<unknown>("GET", `${base}/aplinfo`));

  on(IPC_STORAGE.aplList, async (hostId: string, node: string): Promise<AplEntry[]> => {
    const r = nodeRef(hostId, node);
    return listApl(r.hostId, r.base);
  });

  on(
    IPC_STORAGE.aplDownload,
    async (hostId: string, node: string, storage: string, template: string): Promise<string> => {
      const r = nodeRef(hostId, node);
      const s = storageName(storage);
      if (typeof template !== "string" || template === "") throw new Error("template inconnu");
      // The node's own list is the whitelist: the renderer cannot name anything else.
      if (!(await listApl(r.hostId, r.base)).some((e) => e.template === template)) throw new Error("template inconnu");
      return expectUpid(
        await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/aplinfo`, { storage: s, template }),
      );
    },
  );

  const readNet = async (hostId: string, base: string) => {
    const { data, extra } = await (await transport(hostId)).requestRaw<unknown>("GET", `${base}/network`);
    return { ifaces: parseNetwork(data), extra };
  };

  on(IPC_STORAGE.netList, async (hostId: string, node: string): Promise<NetListResult> => {
    const r = nodeRef(hostId, node);
    const [{ ifaces, extra }, hostIps] = await Promise.all([
      readNet(r.hostId, r.base),
      resolveHostIps(deps.hostAddress?.(r.hostId), deps.lookup),
    ]);
    const out: NetListResult = { ifaces, hostIps };
    if (typeof extra.changes === "string" && extra.changes !== "") out.changes = extra.changes;
    return out;
  });

  on(IPC_STORAGE.netCreate, async (hostId: string, node: string, draft: unknown): Promise<void> => {
    const r = nodeRef(hostId, node);
    const d = checkNetDraft(draft, (await readNet(r.hostId, r.base)).ifaces, "create");
    await (await transport(r.hostId)).request<unknown>("POST", `${r.base}/network`, {
      iface: d.iface,
      type: d.type,
      ...netParams(d),
    });
  });

  on(IPC_STORAGE.netUpdate, async (hostId: string, node: string, draft: unknown): Promise<void> => {
    const r = nodeRef(hostId, node);
    const { ifaces } = await readNet(r.hostId, r.base);
    const d = checkNetDraft(draft, ifaces, "update");
    const existing = ifaces.find((i) => i.iface === d.iface);
    const del = existing === undefined ? [] : netDeletes(d, existing);
    const params: Record<string, string | number> = { type: d.type, ...netParams(d) };
    if (del.length > 0) params.delete = del.join(",");
    await (await transport(r.hostId)).request<unknown>("PUT", `${r.base}/network/${d.iface}`, params);
  });

  on(IPC_STORAGE.netDelete, async (hostId: string, node: string, iface: string): Promise<null> => {
    const r = nodeRef(hostId, node);
    const name = checkNetDelete(iface, (await readNet(r.hostId, r.base)).ifaces);
    await (await transport(r.hostId)).request<unknown>("DELETE", `${r.base}/network/${name}`);
    return null;
  });

  on(IPC_STORAGE.netApply, async (hostId: string, node: string, expectedChanges: string): Promise<string> => {
    const r = nodeRef(hostId, node);
    if (typeof expectedChanges !== "string") throw new Error("demande invalide");
    // The diff the user confirmed must be the one that is pending now.
    const { extra } = await readNet(r.hostId, r.base);
    const pending = typeof extra.changes === "string" ? extra.changes : "";
    if (pending !== expectedChanges) throw new Error("refuse : les changements en attente ont change, rechargez");
    return expectUpid(await (await transport(r.hostId)).request<unknown>("PUT", `${r.base}/network`));
  });

  on(IPC_STORAGE.netRevert, async (hostId: string, node: string): Promise<null> => {
    const r = nodeRef(hostId, node);
    await (await transport(r.hostId)).request<unknown>("DELETE", `${r.base}/network`);
    return null;
  });
}
