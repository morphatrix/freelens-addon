import { describe, expect, it, vi } from "vitest";
import { IPC_STORAGE as C } from "../common/ipc-storage";
import { registerStorageHandlers } from "./ipc-storage";

import type { StorageDeps } from "./ipc-storage";
import type { PveTransport } from "./pve/client";

const UPID = "UPID:pve1:0000ABCD:0000000A:0000000B:imgcopy:100:root@pam:";

function harness(
  over: {
    request?: (m: string, p: string, q?: unknown) => unknown;
    upload?: PveTransport["upload"];
    extra?: Record<string, unknown>;
    pick?: () => Promise<{ path: string; size: number } | null>;
    transport?: () => Promise<PveTransport>;
    hostAddress?: () => string | undefined;
    lookup?: (name: string) => Promise<string[]>;
  } = {},
) {
  const handlers = new Map<string, (...a: any[]) => unknown>();
  const requests: { m: string; p: string; q?: unknown }[] = [];
  const events: { ch: string; args: unknown[] }[] = [];
  const t = {
    request: async (m: string, p: string, q?: unknown) => {
      requests.push({ m, p, q });
      return over.request ? over.request(m, p, q) : UPID;
    },
    requestRaw: async (m: string, p: string, q?: unknown) => {
      requests.push({ m, p, q });
      return { data: over.request ? over.request(m, p, q) : UPID, extra: over.extra ?? {} };
    },
    upload: over.upload ?? (async () => UPID),
  } as unknown as PveTransport;
  let clock = 0;
  const deps: StorageDeps = {
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    nodeRef: (h, n) => {
      if (h !== "h1") throw new Error("hote inconnu");
      if (typeof n !== "string" || !/^[a-z0-9]+$/.test(n)) throw new Error("noeud invalide");
      return { hostId: h, base: `/nodes/${n}` };
    },
    expectUpid: (u) => {
      if (typeof u !== "string" || !u.startsWith("UPID:")) throw new Error("reponse inattendue de Proxmox");
      return u;
    },
    transport: over.transport ?? (async () => t),
    emit: (ch, ...args) => void events.push({ ch, args }),
    pickFile: over.pick ?? (async () => ({ path: "/tmp/debian.iso", size: 1000 })),
    now: () => clock,
    ...(over.hostAddress ? { hostAddress: over.hostAddress } : {}),
    ...(over.lookup ? { lookup: over.lookup } : {}),
  };
  registerStorageHandlers((ch, fn) => void handlers.set(ch, fn), deps);
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!(...a);
  return { call, requests, events, tick: (ms: number) => void (clock += ms) };
}

describe("contentList usage", () => {
  const ISO = { volid: "local:iso/a.iso", content: "iso" };
  const reply = (cfg: unknown) => (m: string, p: string) => {
    if (p.endsWith("/content")) return [ISO, { volid: "local:backup/x", content: "backup" }];
    if (p === "/cluster/resources") {
      return [
        { type: "qemu", node: "pve", vmid: 100 },
        { type: "qemu", node: "pve2", vmid: 101 },
      ];
    }
    if (p === "/nodes/pve/qemu/100/config") return cfg;
    if (p === "/nodes/pve2/qemu/101/config") return { ide2: "local:iso/other.iso,media=cdrom", name: "b" };
    return null;
  };
  it("marks an iso attached as a cdrom", async () => {
    const h = harness({ request: reply({ ide2: "local:iso/a.iso,media=cdrom", name: "a" }) });
    const r = (await h.call(C.contentList, "h1", "pve", "local")) as { content: string; usedBy?: number[] }[];
    expect(r.find((i) => i.content === "iso")?.usedBy).toEqual([100]);
    expect(r.find((i) => i.content === "backup")).not.toHaveProperty("usedBy");
  });
  it("marks an unused iso with an empty list", async () => {
    const h = harness({ request: reply({ name: "a, local:iso/a.iso" }) });
    const r = (await h.call(C.contentList, "h1", "pve", "local")) as { content: string; usedBy?: number[] }[];
    expect(r.find((i) => i.content === "iso")?.usedBy).toEqual([]);
  });
  it("falls back to unknown usage when a config cannot be read", async () => {
    const h = harness({
      request: (m, p) => {
        if (p.endsWith("/content")) return [ISO];
        if (p === "/cluster/resources") return [{ type: "qemu", node: "pve", vmid: 100 }];
        throw new Error("500");
      },
    });
    const r = (await h.call(C.contentList, "h1", "pve", "local")) as { usedUnknown?: boolean }[];
    expect(r[0]).toMatchObject({ usedUnknown: true });
    expect(r[0]).not.toHaveProperty("usedBy");
  });
  it("sees a guest of another node on a shared storage", async () => {
    const h = harness({
      request: (m, p) => {
        if (p.endsWith("/content")) return [ISO];
        if (p === "/cluster/resources") return [{ type: "qemu", node: "pve2", vmid: 7 }];
        return { ide2: "local:iso/a.iso,media=cdrom" };
      },
    });
    const r = (await h.call(C.contentList, "h1", "pve", "local")) as { usedBy?: number[] }[];
    expect(r[0]?.usedBy).toEqual([7]);
    expect(h.requests.some((q) => q.p === "/nodes/pve2/qemu/7/config")).toBe(true);
  });
  it.each([
    ["a non-array list", () => ({ not: "array" })],
    ["a guest without an integer vmid", () => [{ type: "qemu", node: "pve", vmid: "100" }]],
    ["a guest with a bad node", () => [{ type: "qemu", node: "../x", vmid: 100 }]],
    ["a guest of unknown type", () => [{ type: "storage", node: "pve", vmid: 100 }]],
  ])("fails closed on %s", async (_n, list) => {
    const h = harness({
      request: (m, p) => (p.endsWith("/content") ? [ISO] : p === "/cluster/resources" ? list() : {}),
    });
    const r = (await h.call(C.contentList, "h1", "pve", "local")) as { usedUnknown?: boolean }[];
    expect(r[0]).toMatchObject({ usedUnknown: true });
  });
  it("caps the config reads at 8 in flight", async () => {
    let live = 0;
    let peak = 0;
    const guests = Array.from({ length: 30 }, (_x, i) => ({ type: "qemu", node: "pve", vmid: 100 + i }));
    const h = harness({
      request: async (m, p) => {
        if (p.endsWith("/content")) return [ISO];
        if (p === "/cluster/resources") return guests;
        live++;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 1));
        live--;
        return {};
      },
    });
    const r = (await h.call(C.contentList, "h1", "pve", "local")) as { usedBy?: number[] }[];
    expect(r[0]?.usedBy).toEqual([]);
    expect(peak).toBeLessThanOrEqual(8);
  });
});

describe("contentList", () => {
  it("lists and parses, with an optional content filter", async () => {
    const h = harness({ request: () => [{ volid: "local:iso/a.iso", content: "iso" }] });
    const r = (await h.call(C.contentList, "h1", "pve", "local", "iso")) as unknown[];
    expect(r).toHaveLength(1);
    expect(h.requests[0]).toEqual({ m: "GET", p: "/nodes/pve/storage/local/content", q: { content: "iso" } });
    await expect(h.call(C.contentList, "h1", "pve", "local", "evil")).rejects.toThrow("contenu invalide");
    await expect(h.call(C.contentList, "h1", "pve", "lo/cal")).rejects.toThrow("stockage invalide");
  });
});

describe("contentDelete", () => {
  const ISO = { volid: "local:iso/a.iso", content: "iso" };
  const BACKUP = { volid: "local:backup/vzdump-qemu-100.vma.zst", content: "backup" };
  /** Storage listing, cluster guests and guest configs; every DELETE answers a UPID. */
  const cluster =
    (listing: object[], guests: { vmid: number; node?: string }[] = [], cfg: unknown = {}) =>
    (m: string, p: string) => {
      if (m === "DELETE") return UPID;
      if (p.endsWith("/content")) return listing;
      if (p === "/cluster/resources") return guests.map((g) => ({ type: "qemu", node: g.node ?? "pve", vmid: g.vmid }));
      if (p.endsWith("/config")) return cfg;
      return null;
    };
  const del = (h: ReturnType<typeof harness>, volid: string, storage = "local") =>
    h.call(C.contentDelete, "h1", "pve", storage, volid);
  const deleted = (h: ReturnType<typeof harness>) => h.requests.some((q) => q.m === "DELETE");

  it("encodes the volid and returns the upid or null", async () => {
    const h = harness({ request: cluster([ISO]) });
    expect(await del(h, "local:iso/a.iso")).toBe(UPID);
    expect(h.requests.at(-1)?.p).toBe("/nodes/pve/storage/local/content/local%3Aiso%2Fa.iso");
    expect(h.requests[0]).toEqual({ m: "GET", p: "/nodes/pve/storage/local/content", q: undefined });
    const n = harness({ request: (m, p) => (m === "DELETE" ? null : cluster([ISO])(m, p)) });
    expect(await del(n, "local:iso/a.iso")).toBeNull();
  });
  it("refuses traversal and foreign storages", async () => {
    const h = harness();
    await expect(del(h, "local:iso/../x")).rejects.toThrow("volid invalide");
    await expect(del(h, "other:iso/a.iso")).rejects.toThrow("volid invalide");
    expect(h.requests).toEqual([]);
  });
  it("refuses a volid that the listing does not contain", async () => {
    const h = harness({ request: cluster([ISO]) });
    await expect(del(h, "local:iso/b.iso")).rejects.toThrow("refuse : volume introuvable");
    expect(deleted(h)).toBe(false);
  });
  it("refuses an iso used by a guest, even on another node", async () => {
    const h = harness({
      request: cluster([ISO], [{ vmid: 100, node: "pve2" }], { ide2: "local:iso/a.iso,media=cdrom" }),
    });
    await expect(del(h, "local:iso/a.iso")).rejects.toThrow("refuse : volume utilise par 100");
    expect(deleted(h)).toBe(false);
  });
  it("accepts an unused iso", async () => {
    const h = harness({ request: cluster([ISO], [{ vmid: 100 }], { ide2: "none,media=cdrom" }) });
    expect(await del(h, "local:iso/a.iso")).toBe(UPID);
  });
  it("refuses when the usage is unknown", async () => {
    const h = harness({
      request: (m, p) => {
        if (p === "/cluster/resources") throw new Error("500");
        return cluster([ISO])(m, p);
      },
    });
    await expect(del(h, "local:iso/a.iso")).rejects.toThrow("refuse : utilisation inconnue");
    expect(deleted(h)).toBe(false);
  });
  it.each([
    ["a null config", null],
    ["a non-object config", "x"],
  ])("fails closed on %s", async (_n, cfg) => {
    const h = harness({
      request: (m, p) => (p.endsWith("/config") ? cfg : cluster([ISO], [{ vmid: 100 }])(m, p)),
    });
    await expect(del(h, "local:iso/a.iso")).rejects.toThrow("refuse : utilisation inconnue");
    expect(deleted(h)).toBe(false);
  });
  it.each([
    ["lvm-thin disk", "local-lvm", "local-lvm:vm-100-disk-0", "images", 100],
    ["file disk without prefix", "local", "local:100/vm-100-disk-0.qcow2", "images", 100],
    ["base volume of a template", "local-lvm", "local-lvm:base-102-disk-0", "images", 102],
    ["container volume", "local-lvm", "local-lvm:subvol-103-disk-0", "rootdir", 103],
  ])("refuses the %s of an existing guest", async (_n, storage, volid, content, vmid) => {
    const h = harness({ request: cluster([{ volid, content, vmid }], [{ vmid }]) });
    await expect(del(h, volid, storage)).rejects.toThrow(`refuse : disque de l invite ${vmid}`);
    expect(deleted(h)).toBe(false);
  });
  it("accepts an orphan disk and a backup", async () => {
    const disk = { volid: "local-lvm:vm-100-disk-0", content: "images", vmid: 100 };
    const h = harness({ request: cluster([disk, BACKUP], [{ vmid: 101 }]) });
    expect(await del(h, "local-lvm:vm-100-disk-0", "local-lvm")).toBe(UPID);
    expect(await del(h, "local:backup/vzdump-qemu-100.vma.zst")).toBe(UPID);
  });
  it("refuses a disk when the guest list cannot be read", async () => {
    const disk = { volid: "local-lvm:vm-100-disk-0", content: "images", vmid: 100 };
    const h = harness({
      request: (m, p) => {
        if (p === "/cluster/resources") throw new Error("500");
        return cluster([disk])(m, p);
      },
    });
    await expect(del(h, "local-lvm:vm-100-disk-0", "local-lvm")).rejects.toThrow("refuse : utilisation inconnue");
  });
});

describe("isoUpload", () => {
  it("refuses an unknown token without any request", async () => {
    const h = harness();
    await expect(h.call(C.isoUpload, "h1", "pve", "local", "nope", "upload-0001")).rejects.toThrow(
      "fichier introuvable",
    );
    expect(h.requests).toEqual([]);
  });

  it("picks, uploads once with progress, and burns the token", async () => {
    const upload = vi.fn(
      async (_p: string, _f: Record<string, string>, _file: unknown, onProgress: (n: number) => void) => {
        onProgress(500);
        return UPID;
      },
    );
    const h = harness({ upload: upload as unknown as PveTransport["upload"] });
    const p = (await h.call(C.isoPick)) as { token: string; name: string; size: number };
    expect(p).toMatchObject({ name: "debian.iso", size: 1000 });
    expect(p.token).toMatch(/^[0-9a-f]{32}$/);
    expect(await h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0001")).toBe(UPID);
    expect(upload.mock.calls[0]?.[0]).toBe("/nodes/pve/storage/local/upload");
    expect(upload.mock.calls[0]?.[1]).toEqual({ content: "iso", filename: "debian.iso" });
    expect(upload.mock.calls[0]?.[2]).toEqual({ path: "/tmp/debian.iso", name: "debian.iso", size: 1000 });
    const progress = h.events.filter((e) => e.ch === C.evUploadProgress).map((e) => e.args[0]);
    expect(progress.at(-1)).toEqual({ uploadId: "upload-0001", sent: 1000, size: 1000 });
    await expect(h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0002")).rejects.toThrow(
      "fichier introuvable",
    );
  });

  it("expires the token after 10 minutes", async () => {
    const h = harness();
    const p = (await h.call(C.isoPick)) as { token: string };
    h.tick(10 * 60 * 1000 + 1);
    await expect(h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0001")).rejects.toThrow(
      "fichier introuvable",
    );
    expect(h.requests).toEqual([]);
  });

  it("validates the upload id and cancels through its abort controller", async () => {
    let signal: AbortSignal | undefined;
    const upload = (async (_p: string, _f: unknown, _file: unknown, _o: unknown, s: AbortSignal) => {
      signal = s;
      await new Promise((_r, rej) => s.addEventListener("abort", () => rej(new Error("envoi annule"))));
    }) as unknown as PveTransport["upload"];
    const h = harness({ upload });
    const p = (await h.call(C.isoPick)) as { token: string };
    await expect(h.call(C.isoUpload, "h1", "pve", "local", p.token, "x")).rejects.toThrow(
      "identifiant d envoi invalide",
    );
    const q = (await h.call(C.isoPick)) as { token: string };
    const run = h.call(C.isoUpload, "h1", "pve", "local", q.token, "upload-0001") as Promise<unknown>;
    await vi.waitFor(() => expect(signal).toBeDefined());
    await h.call(C.uploadCancel, "upload-0001");
    expect(signal?.aborted).toBe(true);
    await expect(run).rejects.toThrow("envoi annule");
  });
});

describe("isoPick name rule", () => {
  it("returns null on cancel and refuses an invalid file name", async () => {
    const mk = (file: { path: string; size: number } | null) => {
      const handlers = new Map<string, (...a: any[]) => unknown>();
      registerStorageHandlers((ch, fn) => void handlers.set(ch, fn), {
        knownHost: (i) => i as string,
        nodeRef: () => ({ hostId: "h1", base: "/nodes/pve" }),
        expectUpid: (u) => u as string,
        transport: async () => ({}) as PveTransport,
        emit: () => undefined,
        pickFile: async () => file,
      });
      return handlers.get(C.isoPick)!;
    };
    expect(await mk(null)()).toBeNull();
    await expect(mk({ path: "/tmp/a b.iso", size: 1 })()).rejects.toThrow("nom de fichier invalide");
    await expect(mk({ path: "/tmp/a.txt", size: 1 })()).rejects.toThrow("nom de fichier invalide");
    expect(await mk({ path: "/tmp/a.img", size: 1 })()).toMatchObject({ name: "a.img" });
  });
});

describe("upload progress throttle", () => {
  it("emits one event for 10 updates within 100 ms, then the final one", async () => {
    const holder: { h?: ReturnType<typeof harness> } = {};
    const upload = (async (_p: string, _f: unknown, _file: unknown, onProgress: (n: number) => void) => {
      for (let i = 1; i <= 10; i++) {
        onProgress(i * 10);
        holder.h?.tick(10);
      }
      return UPID;
    }) as unknown as PveTransport["upload"];
    const h = harness({ upload });
    holder.h = h;
    const p = (await h.call(C.isoPick)) as { token: string };
    await h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0001");
    const ev = h.events.filter((e) => e.ch === C.evUploadProgress);
    expect(ev).toHaveLength(2);
    expect(ev[1]?.args[0]).toMatchObject({ sent: 1000 });
  });
});

describe("downloadUrl and urlMetadata", () => {
  const ok = { url: "https://example.org/a.iso", filename: "a.iso", content: "iso", verifyCertificates: true };
  it("posts the validated parameters", async () => {
    const h = harness();
    const sum = "a".repeat(64);
    expect(
      await h.call(C.downloadUrl, "h1", "pve", "local", {
        ...ok,
        checksum: sum,
        algorithm: "sha256",
        verifyCertificates: false,
      }),
    ).toBe(UPID);
    expect(h.requests[0]).toEqual({
      m: "POST",
      p: "/nodes/pve/storage/local/download-url",
      q: {
        url: ok.url,
        filename: "a.iso",
        content: "iso",
        checksum: sum,
        "checksum-algorithm": "sha256",
        "verify-certificates": 0,
      },
    });
  });
  it("refuses bad input without request", async () => {
    const h = harness();
    const bad = (o: object) => h.call(C.downloadUrl, "h1", "pve", "local", { ...ok, ...o });
    await expect(bad({ url: "file:///etc/passwd" })).rejects.toThrow("url invalide");
    await expect(bad({ url: "https://a/b c" })).rejects.toThrow("url invalide");
    await expect(bad({ filename: "../a.iso" })).rejects.toThrow("nom de fichier invalide");
    await expect(bad({ filename: "a.txt" })).rejects.toThrow("nom de fichier invalide");
    await expect(bad({ content: "backup" })).rejects.toThrow("contenu invalide");
    await expect(bad({ checksum: "zz", algorithm: "sha256" })).rejects.toThrow("somme de controle invalide");
    await expect(bad({ checksum: "a".repeat(64) })).rejects.toThrow("somme de controle invalide");
    await expect(bad({ checksum: "a".repeat(64), algorithm: "crc" })).rejects.toThrow("algorithme invalide");
    await expect(bad({ verifyCertificates: "yes" })).rejects.toThrow("option invalide");
    expect(h.requests).toEqual([]);
  });
  it("reads url metadata", async () => {
    const h = harness({ request: () => ({ filename: "a.iso", size: 5, mimetype: "x", junk: 1 }) });
    expect(await h.call(C.urlMetadata, "h1", "pve", "https://example.org/a.iso")).toEqual({
      filename: "a.iso",
      size: 5,
      mimetype: "x",
    });
    expect(h.requests[0]).toMatchObject({
      m: "GET",
      p: "/nodes/pve/query-url-metadata",
      q: { url: "https://example.org/a.iso", "verify-certificates": 1 },
    });
    await expect(h.call(C.urlMetadata, "h1", "pve", "ftp://x")).rejects.toThrow("url invalide");
  });
});

describe("templates", () => {
  const apl = [{ template: "debian-12-standard_12.7-1_amd64.tar.zst", package: "debian-12-standard", type: "lxc" }];
  it("lists parsed entries", async () => {
    const h = harness({ request: () => apl });
    expect(await h.call(C.aplList, "h1", "pve")).toHaveLength(1);
  });
  it("downloads a listed template and refuses an absent one", async () => {
    const h = harness({ request: (m) => (m === "GET" ? apl : UPID) });
    expect(await h.call(C.aplDownload, "h1", "pve", "local", apl[0]?.template)).toBe(UPID);
    expect(h.requests.at(-1)).toEqual({
      m: "POST",
      p: "/nodes/pve/aplinfo",
      q: { storage: "local", template: apl[0]?.template },
    });
    const before = h.requests.length;
    await expect(h.call(C.aplDownload, "h1", "pve", "local", "evil.tar.zst")).rejects.toThrow("template inconnu");
    expect(h.requests.slice(before).every((r) => r.m === "GET")).toBe(true);
  });
});

describe("credentials in urls", () => {
  const ok = { filename: "a.iso", content: "iso", verifyCertificates: true };
  it("refuses user:pass@ and user@ in downloadUrl and urlMetadata", async () => {
    const h = harness();
    for (const url of [
      "https://user:pass@example.org/a.iso",
      "https://user@example.org/a.iso",
      "http://:pw@example.org/a.iso",
      "https://@example.org/a.iso",
    ]) {
      await expect(h.call(C.downloadUrl, "h1", "pve", "local", { ...ok, url })).rejects.toThrow("url invalide");
      await expect(h.call(C.urlMetadata, "h1", "pve", url)).rejects.toThrow("url invalide");
    }
    expect(h.requests).toEqual([]);
    await h.call(C.urlMetadata, "h1", "pve", "https://example.org/a@b.iso?x=a@b");
    expect(h.requests).toHaveLength(1);
  });
});

describe("local file errors never leak the path", () => {
  const enoent = () =>
    Object.assign(new Error("ENOENT: no such file or directory, stat '/home/secret/x.iso'"), { code: "ENOENT" });
  it("isoPick maps any picker error to fichier introuvable", async () => {
    const h = harness({
      pick: async () => {
        throw enoent();
      },
    });
    const err = await (h.call(C.isoPick) as Promise<unknown>).catch((e: Error) => e);
    expect((err as Error).message).toBe("fichier introuvable");
  });
  it("isoUpload maps an fs error of the transport to fichier introuvable", async () => {
    const upload = (async () => {
      throw Object.assign(new Error("EACCES: permission denied, open '/tmp/debian.iso'"), {
        code: "EACCES",
        syscall: "open",
        path: "/tmp/debian.iso",
      });
    }) as unknown as PveTransport["upload"];
    const h = harness({ upload });
    const p = (await h.call(C.isoPick)) as { token: string };
    const err = await (h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0001") as Promise<unknown>).catch(
      (e: Error) => e,
    );
    expect((err as Error).message).toBe("fichier introuvable");
    expect(JSON.stringify(err)).not.toContain("/tmp");
  });
  it("leaves a socket reset (syscall read) untouched", async () => {
    const upload = (async () => {
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" });
    }) as unknown as PveTransport["upload"];
    const h = harness({ upload });
    const p = (await h.call(C.isoPick)) as { token: string };
    await expect(h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0001")).rejects.toThrow("read ECONNRESET");
  });
  it("leaves network errors untouched", async () => {
    const upload = (async () => {
      throw Object.assign(new Error("connexion refusee"), { code: "ECONNREFUSED", syscall: "connect" });
    }) as unknown as PveTransport["upload"];
    const h = harness({ upload });
    const p = (await h.call(C.isoPick)) as { token: string };
    await expect(h.call(C.isoUpload, "h1", "pve", "local", p.token, "upload-0001")).rejects.toThrow(
      "connexion refusee",
    );
  });
});

describe("upload registration race", () => {
  it("registers the upload before the first await: duplicate id and cancel are handled", async () => {
    let release!: (t: PveTransport) => void;
    const gate = new Promise<PveTransport>((r) => (release = r));
    let signal: AbortSignal | undefined;
    const upload = (async (_p: string, _f: unknown, _file: unknown, _o: unknown, s: AbortSignal) => {
      signal = s;
      return UPID;
    }) as unknown as PveTransport["upload"];
    const h = harness({ upload, transport: () => gate });
    const a = (await h.call(C.isoPick)) as { token: string };
    const b = (await h.call(C.isoPick)) as { token: string };
    const run = h.call(C.isoUpload, "h1", "pve", "local", a.token, "upload-0001") as Promise<unknown>;
    await expect(h.call(C.isoUpload, "h1", "pve", "local", b.token, "upload-0001")).rejects.toThrow(
      "envoi deja en cours",
    );
    await h.call(C.uploadCancel, "upload-0001");
    release({ upload } as unknown as PveTransport);
    await expect(run).rejects.toThrow("envoi annule");
    expect(signal).toBeUndefined();
  });
});

describe("node network", () => {
  const RAW = [
    { iface: "nic0", type: "eth", active: 1, method: "manual" },
    {
      iface: "vmbr0",
      type: "bridge",
      active: 1,
      autostart: 1,
      bridge_ports: "nic0",
      cidr: "10.0.0.10/24",
      gateway: "10.0.0.1",
    },
  ];
  it("netList returns ifaces and surfaces changes", async () => {
    const h = harness({ request: () => RAW, extra: { changes: "--- a\n+++ b" } });
    const r = (await h.call(C.netList, "h1", "pve")) as { ifaces: { iface: string }[]; changes?: string };
    expect(r.ifaces.map((i) => i.iface)).toEqual(["nic0", "vmbr0"]);
    expect(r.changes).toBe("--- a\n+++ b");
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/nodes/pve/network" });
    const n = harness({ request: () => RAW });
    expect(await n.call(C.netList, "h1", "pve")).not.toHaveProperty("changes");
  });
  it("netList resolves the host address to hostIps", async () => {
    const lit = harness({ request: () => RAW, hostAddress: () => "[fd00::1]" });
    expect(((await lit.call(C.netList, "h1", "pve")) as { hostIps: string[] }).hostIps).toEqual(["fd00::1"]);
    const v4 = harness({ request: () => RAW, hostAddress: () => "10.0.0.10" });
    expect(((await v4.call(C.netList, "h1", "pve")) as { hostIps: string[] }).hostIps).toEqual(["10.0.0.10"]);
    const named = harness({ request: () => RAW, hostAddress: () => "pve.home.lan", lookup: async () => ["10.0.0.10"] });
    expect(((await named.call(C.netList, "h1", "pve")) as { hostIps: string[] }).hostIps).toEqual(["10.0.0.10"]);
  });
  it("netList gives an empty hostIps when the lookup never answers", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({
        request: () => RAW,
        hostAddress: () => "pve.home.lan",
        lookup: () => new Promise<string[]>(() => undefined),
      });
      const p = h.call(C.netList, "h1", "pve") as Promise<{ hostIps: string[] }>;
      await vi.advanceTimersByTimeAsync(3000);
      expect((await p).hostIps).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("netList gives an empty hostIps when the lookup fails", async () => {
    const h = harness({
      request: () => RAW,
      hostAddress: () => "pve.home.lan",
      lookup: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(((await h.call(C.netList, "h1", "pve")) as { hostIps: string[] }).hostIps).toEqual([]);
  });
  it("netCreate posts type, name and parameters", async () => {
    const h = harness({ request: (m) => (m === "GET" ? RAW : null) });
    await h.call(C.netCreate, "h1", "pve", {
      iface: "vmbr1",
      type: "bridge",
      autostart: true,
      bridgePorts: "nic0",
      bridgeVlanAware: true,
    });
    expect(h.requests[1]).toEqual({
      m: "POST",
      p: "/nodes/pve/network",
      q: { iface: "vmbr1", type: "bridge", autostart: 1, bridge_ports: "nic0", bridge_vlan_aware: 1 },
    });
  });
  it("netCreate refuses bad drafts without any mutation", async () => {
    const h = harness({ request: () => RAW });
    await expect(
      h.call(C.netCreate, "h1", "pve", { iface: "vmbr0;rm", type: "bridge", autostart: true }),
    ).rejects.toThrow("nom d interface invalide");
    await expect(
      h.call(C.netCreate, "h1", "pve", {
        iface: "vmbr1",
        type: "bridge",
        autostart: true,
        cidr: "10.0.0.1/24",
        gateway: "fd00::1",
      }),
    ).rejects.toThrow("passerelle invalide");
    expect(h.requests.filter((r) => r.m !== "GET")).toEqual([]);
  });
  it("netUpdate sends type and the delete list", async () => {
    const h = harness({ request: (m) => (m === "GET" ? RAW : null) });
    await h.call(C.netUpdate, "h1", "pve", {
      iface: "vmbr0",
      type: "bridge",
      autostart: true,
      bridgePorts: "nic0",
      cidr: "10.0.0.10/24",
    });
    expect(h.requests[1]).toEqual({
      m: "PUT",
      p: "/nodes/pve/network/vmbr0",
      q: { type: "bridge", autostart: 1, bridge_ports: "nic0", cidr: "10.0.0.10/24", delete: "gateway" },
    });
  });
  it("netApply applies only the diff the user confirmed", async () => {
    const same = harness({ request: (m) => (m === "GET" ? RAW : UPID), extra: { changes: "+a\n-b" } });
    expect(await same.call(C.netApply, "h1", "pve", "+a\n-b")).toBe(UPID);
    expect(same.requests.at(-1)).toMatchObject({ m: "PUT" });
    const other = harness({ request: (m) => (m === "GET" ? RAW : UPID), extra: { changes: "+a\n-b\n+c" } });
    await expect(other.call(C.netApply, "h1", "pve", "+a\n-b")).rejects.toThrow("ont change, rechargez");
    expect(other.requests.some((q) => q.m === "PUT")).toBe(false);
    const none = harness({ request: (m) => (m === "GET" ? RAW : UPID) });
    await expect(none.call(C.netApply, "h1", "pve", "+a")).rejects.toThrow("ont change");
    await expect(none.call(C.netApply, "h1", "pve", undefined)).rejects.toThrow("demande invalide");
  });
  it("netDelete, netApply and netRevert", async () => {
    const h = harness({ request: (m) => (m === "GET" ? RAW : m === "PUT" ? UPID : null) });
    expect(await h.call(C.netDelete, "h1", "pve", "vmbr0")).toBeNull();
    expect(h.requests[1]).toEqual({ m: "DELETE", p: "/nodes/pve/network/vmbr0", q: undefined });
    await expect(h.call(C.netDelete, "h1", "pve", "nic0")).rejects.toThrow("non supprimable");
    expect(await h.call(C.netApply, "h1", "pve", "")).toBe(UPID);
    expect(h.requests.at(-1)).toEqual({ m: "PUT", p: "/nodes/pve/network", q: undefined });
    expect(await h.call(C.netRevert, "h1", "pve")).toBeNull();
    expect(h.requests.at(-1)).toEqual({ m: "DELETE", p: "/nodes/pve/network", q: undefined });
  });
});
