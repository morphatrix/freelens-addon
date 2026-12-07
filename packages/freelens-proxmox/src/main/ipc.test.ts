import { Common } from "@freelensapp/extensions";
import { describe, expect, it, vi } from "vitest";
import { IPC_STORAGE } from "../common/ipc-storage";
import { IPC } from "../common/types";
import { createTransports, registerHandlers } from "./ipc";
import { PveError } from "./pve/client";

import type { HostConfig, HostDraft, TlsProbe } from "../common/types";
import type { IpcDeps } from "./ipc";
import type { PveTransport } from "./pve/client";

const SECRET = "s3cr3t-token-value";
const PW = "S3ntinel-Pw!7";
const FP = Array.from({ length: 32 }, () => "AB").join(":");
const FP2 = Array.from({ length: 32 }, () => "CD").join(":");
const UPID = "UPID:pve1:0000ABCD:0000000A:0000000B:qmstart:100:root@pam:";

const tlsOk = (over: Partial<TlsProbe> = {}): TlsProbe => ({
  trusted: true,
  fingerprint: FP,
  subject: "CN=pve",
  issuer: "CN=ca",
  validTo: "x",
  ...over,
});

function harness(
  opts: {
    probe?: TlsProbe | Error;
    request?: (m: string, p: string, q?: unknown, address?: string) => unknown;
    lookup?: (name: string) => Promise<string[]>;
  } = {},
) {
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const hosts = new Map<string, HostConfig>();
  const secrets = new Map<string, string>();
  const requests: { m: string; p: string; q?: unknown; secret: string; address?: string }[] = [];
  const created: { secret: string; fp?: string }[] = [];
  const consoles = {
    startTerm: vi.fn(async () => undefined),
    startVnc: vi.fn(async () => ({ password: "pw" })),
    input: vi.fn(),
    resize: vi.fn(),
    send: vi.fn(),
    stop: vi.fn(),
    stopHost: vi.fn(),
    stopGuest: vi.fn(),
  };
  const watcher = { states: vi.fn(() => []), select: vi.fn(), refresh: vi.fn(async () => undefined) };
  const index = {
    query: vi.fn((_q: string, _l: number, hosts: { hostId: string }[]) => ({
      hits: [],
      total: 0,
      hosts: hosts.map((h) => ({ hostId: h.hostId, indexedAt: null, stale: false })),
    })),
  };
  const registry = {
    list: () => [...hosts.values()],
    get: (id: string) => hosts.get(id),
    save: async (h: HostConfig) => void hosts.set(h.id, h),
    delete: async (id: string) => void hosts.delete(id),
    setLearned: vi.fn(
      async (
        id: string,
        expected: Pick<HostConfig, "address" | "port" | "tokenId">,
        primaryNode: string | undefined,
        fallbacks: HostConfig["fallbacks"],
      ) => {
        const h = hosts.get(id);
        if (!h) return false;
        if (h.address !== expected.address || h.port !== expected.port || h.tokenId !== expected.tokenId) return false;
        const { fallbacks: _f, primaryNode: _p, ...rest } = h;
        hosts.set(id, {
          ...rest,
          ...(primaryNode ? { primaryNode } : {}),
          ...(fallbacks?.length ? { fallbacks } : {}),
        });
        return true;
      },
    ),
  } as unknown as IpcDeps["registry"];
  const secretStore = {
    getTokenSecret: async (id: string) => {
      const s = secrets.get(id);
      if (s === undefined) throw new Error(`no token secret for host ${id}`);
      return s;
    },
    setTokenSecret: async (id: string, s: string) => void secrets.set(id, s),
    delete: async (id: string) => void secrets.delete(id),
  } as unknown as IpcDeps["secrets"];
  const createTransport: IpcDeps["createTransport"] = (o) => {
    created.push({ secret: o.secret, fp: o.tlsFingerprint });
    const answer = async (m: string, p: string, q?: unknown) => {
      requests.push({ m, p, q, secret: o.secret, address: o.address });
      return opts.request ? opts.request(m, p, q, o.address) : { version: "8.2" };
    };
    const t: PveTransport = {
      openWebSocket: () => Promise.reject(new Error("not implemented")),
      async requestRaw<T>(m: string, p: string, q?: unknown) {
        return { data: (await answer(m, p, q)) as T, extra: {} };
      },
      upload: () => Promise.reject(new Error("not implemented")),
      async request<T>(m: string, p: string, q?: unknown) {
        return (await answer(m, p, q)) as T;
      },
    };
    return t;
  };
  const closeDetachedConsoles = vi.fn();
  const consoleDetach = vi.fn(async () => undefined);
  const warn = vi.fn();
  const transports = createTransports(registry, secretStore, createTransport, warn, opts.lookup);
  const deps: IpcDeps = {
    closeDetachedConsoles,
    consoleDetach,
    registry,
    secrets: secretStore,
    transports,
    watcher: watcher as unknown as IpcDeps["watcher"],
    index: { query: index.query } as unknown as IpcDeps["index"],
    consoles,
    probeTls: async () => {
      const p = opts.probe ?? tlsOk();
      if (p instanceof Error) throw p;
      return p;
    },
    createTransport,
    newId: () => "gen-id",
  };
  registerHandlers({ handle: (ch, fn) => void handlers.set(ch, fn) }, deps);
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!(undefined, ...a);
  const callFrom = (e: unknown, ch: string, ...a: unknown[]) => handlers.get(ch)!(e, ...a);
  return {
    call,
    callFrom,
    hosts,
    secrets,
    requests,
    created,
    watcher,
    index,
    consoles,
    closeDetachedConsoles,
    consoleDetach,
    registry,
    transports,
    warn,
  };
}

const draft = (over: Partial<HostDraft> = {}): HostDraft => ({
  name: "PVE",
  address: "10.0.0.20",
  port: 8006,
  tokenId: "root@pam!freelens",
  tokenSecret: SECRET,
  ...over,
});

describe("vmSearch", () => {
  it("renvoie un resultat vide pour une requete non chaine", async () => {
    const h = harness();
    h.watcher.states.mockReturnValue([{ hostId: "h1", status: "up" }] as never);
    const r = await h.call(IPC.vmSearch, 42);
    expect(r).toEqual({ hits: [], total: 0, hosts: [{ hostId: "h1", indexedAt: null, stale: false }] });
    expect(h.index.query).toHaveBeenCalledWith("", 50, [{ hostId: "h1", status: "up" }]);
  });

  it("borne la limite entre 1 et 200, defaut 50", async () => {
    const h = harness();
    await h.call(IPC.vmSearch, "web", 1000);
    await h.call(IPC.vmSearch, "web", 0);
    await h.call(IPC.vmSearch, "web", 2.5);
    await h.call(IPC.vmSearch, "web");
    expect(h.index.query.mock.calls.map((c) => c[1])).toEqual([200, 1, 50, 50]);
  });
});

describe("hostsSave", () => {
  it("generates an id, stores the secret apart and returns no secret", async () => {
    const h = harness();
    const saved = (await h.call(IPC.hostsSave, draft())) as HostConfig;
    expect(saved.id).toBe("gen-id");
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    expect(JSON.stringify([...h.hosts.values()])).not.toContain(SECRET);
    expect(h.secrets.get("gen-id")).toBe(SECRET);
    expect(h.watcher.refresh).toHaveBeenCalled();
  });

  it("restores the previous secret when saving an existing host fails", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    h.hosts.set = () => {
      throw new Error("disk full");
    };
    await expect(h.call(IPC.hostsSave, draft({ id: "gen-id", tokenSecret: "new-secret" }))).rejects.toThrow(
      "disk full",
    );
    expect(h.secrets.get("gen-id")).toBe(SECRET);
  });

  it("deletes the secret when a failed save had no previous one", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    h.secrets.delete("gen-id");
    h.hosts.set = () => {
      throw new Error("disk full");
    };
    await expect(h.call(IPC.hostsSave, draft({ id: "gen-id", tokenSecret: "new-secret" }))).rejects.toThrow(
      "disk full",
    );
    expect(h.secrets.has("gen-id")).toBe(false);
  });

  it("requires a secret for a new host", async () => {
    const h = harness();
    await expect(h.call(IPC.hostsSave, draft({ tokenSecret: "" }))).rejects.toThrow("secret");
    expect(h.hosts.size).toBe(0);
  });

  it("keeps the stored secret when an existing host is saved with an empty one", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    await h.call(IPC.hostsSave, draft({ id: "gen-id", name: "Renamed", tokenSecret: "" }));
    expect(h.secrets.get("gen-id")).toBe(SECRET);
    expect(h.hosts.get("gen-id")?.name).toBe("Renamed");
  });

  it("requires a new secret when address, port or token id change", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    for (const over of [{ address: "evil.example" }, { port: 9999 }, { tokenId: "other@pam!x" }]) {
      await expect(h.call(IPC.hostsSave, draft({ id: "gen-id", tokenSecret: "", ...over }))).rejects.toThrow("secret");
    }
    expect(h.hosts.get("gen-id")?.address).toBe("10.0.0.20");
    await h.call(IPC.hostsSave, draft({ id: "gen-id", tokenSecret: "new", address: "10.0.0.21" }));
    expect(h.secrets.get("gen-id")).toBe("new");
  });

  it("rejects an invalid draft", async () => {
    const h = harness();
    await expect(h.call(IPC.hostsSave, draft({ tokenId: "bad" }))).rejects.toThrow();
    await expect(h.call(IPC.hostsSave, draft({ port: 0 }))).rejects.toThrow();
    await expect(h.call(IPC.hostsSave, draft({ address: " " }))).rejects.toThrow();
  });

  it("deletes the host and its secret", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    await h.call(IPC.hostsDelete, "gen-id");
    expect(h.hosts.size).toBe(0);
    expect(h.secrets.size).toBe(0);
    expect(h.watcher.refresh).toHaveBeenCalled();
    expect(h.consoles.stopHost).toHaveBeenCalledWith("gen-id");
    expect(h.closeDetachedConsoles).toHaveBeenCalledWith("gen-id");
  });

  it("stops the consoles of a host whose endpoint changed, not on a rename", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    await h.call(IPC.hostsSave, draft({ id: "gen-id", name: "Renamed", tokenSecret: "" }));
    expect(h.consoles.stopHost).not.toHaveBeenCalled();
    await h.call(IPC.hostsSave, draft({ id: "gen-id", tokenSecret: "new", address: "10.0.0.21" }));
    expect(h.consoles.stopHost).toHaveBeenCalledWith("gen-id");
    expect(h.closeDetachedConsoles).toHaveBeenCalledWith("gen-id");
  });
});

describe("consoles", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const setup = async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    return h;
  };

  it("hands the sender webContents of the start call to the manager", async () => {
    const h = await setup();
    const sender = { on: vi.fn(), removeListener: vi.fn() };
    await h.callFrom({ sender }, IPC.consoleTermStart, ID, "gen-id", "pve1", 80, 24);
    expect(h.consoles.startTerm).toHaveBeenCalledWith(ID, "gen-id", "pve1", 80, 24, sender);
    await h.callFrom({ sender }, IPC.consoleVncStart, ID, "gen-id", "pve1", "qemu", 101);
    expect(h.consoles.startVnc).toHaveBeenCalledWith(ID, "gen-id", "pve1", "qemu", 101, sender);
  });

  it("starts a terminal with validated parameters", async () => {
    const h = await setup();
    await h.call(IPC.consoleTermStart, ID, "gen-id", "pve1", 80, 24);
    expect(h.consoles.startTerm).toHaveBeenCalledWith(ID, "gen-id", "pve1", 80, 24, undefined);
    await expect(h.call(IPC.consoleTermStart, ID, "nope", "pve1", 80, 24)).rejects.toThrow("hote inconnu");
    await expect(h.call(IPC.consoleTermStart, "bad", "gen-id", "pve1", 80, 24)).rejects.toThrow("session");
    await expect(h.call(IPC.consoleTermStart, ID, "gen-id", "a/b", 80, 24)).rejects.toThrow("noeud");
    for (const [c, r] of [
      [0, 24],
      [80, 1001],
      [1.5, 24],
      ["80", 24],
    ]) {
      await expect(h.call(IPC.consoleTermStart, ID, "gen-id", "pve1", c, r)).rejects.toThrow("taille");
    }
    expect(h.consoles.startTerm).toHaveBeenCalledTimes(1);
  });

  it("starts vnc and returns the password", async () => {
    const h = await setup();
    expect(await h.call(IPC.consoleVncStart, ID, "gen-id", "pve1", "qemu", 101)).toEqual({ password: "pw" });
    await expect(h.call(IPC.consoleVncStart, ID, "gen-id", "pve1", "disk", 101)).rejects.toThrow("type");
    await expect(h.call(IPC.consoleVncStart, ID, "gen-id", "pve1", "lxc", 0)).rejects.toThrow("vmid");
    await expect(h.call(IPC.consoleVncStart, ID, "gen-id", "../x", "lxc", 100)).rejects.toThrow("noeud");
    expect(h.consoles.startVnc).toHaveBeenCalledTimes(1);
  });

  it("validates input, resize, send and stop", async () => {
    const h = await setup();
    await h.call(IPC.consoleInput, ID, "é");
    expect(h.consoles.input).toHaveBeenCalledWith(ID, "é");
    await expect(h.call(IPC.consoleInput, ID, "a".repeat(64 * 1024 + 1))).rejects.toThrow("entree");
    await expect(h.call(IPC.consoleInput, ID, 5)).rejects.toThrow("entree");
    await expect(h.call(IPC.consoleInput, "bad", "a")).rejects.toThrow("session");
    await h.call(IPC.consoleResize, ID, 100, 40);
    expect(h.consoles.resize).toHaveBeenCalledWith(ID, 100, 40);
    await expect(h.call(IPC.consoleResize, ID, 0, 40)).rejects.toThrow("taille");
    await h.call(IPC.consoleSend, ID, new Uint8Array([1]));
    expect(h.consoles.send).toHaveBeenCalledTimes(1);
    await expect(h.call(IPC.consoleSend, ID, new Uint8Array(1024 * 1024 + 1))).rejects.toThrow("trame");
    await expect(h.call(IPC.consoleSend, ID, "text")).rejects.toThrow("trame");
    await h.call(IPC.consoleStop, ID);
    expect(h.consoles.stop).toHaveBeenCalledWith(ID, undefined);
    await expect(h.call(IPC.consoleStop, "bad")).rejects.toThrow("session");
  });

  it("passes the sender as owner to send and stop", async () => {
    const h = await setup();
    const sender = { on: vi.fn(), removeListener: vi.fn() };
    await h.callFrom({ sender }, IPC.consoleSend, ID, new Uint8Array([1]));
    expect(h.consoles.send).toHaveBeenCalledWith(ID, new Uint8Array([1]), sender);
    await h.callFrom({ sender }, IPC.consoleStop, ID);
    expect(h.consoles.stop).toHaveBeenCalledWith(ID, sender);
  });

  it("opens the detached window for a known host and a valid guest", async () => {
    const h = await setup();
    await h.call(IPC.consoleDetach, "gen-id", "pve1", "qemu", 101, "web");
    expect(h.consoles.stopGuest).toHaveBeenCalledWith("gen-id", "pve1", "qemu", 101, "console detachee");
    expect(h.consoles.stopGuest.mock.invocationCallOrder[0]).toBeLessThan(h.consoleDetach.mock.invocationCallOrder[0]!);
    expect(h.consoleDetach).toHaveBeenCalledWith(expect.objectContaining({ id: "gen-id" }), {
      node: "pve1",
      kind: "qemu",
      vmid: 101,
      name: "web",
    });
  });

  it("refuses an invalid detach target", async () => {
    const h = await setup();
    const bad = (...a: unknown[]) => h.call(IPC.consoleDetach, ...a);
    await expect(bad("nope", "pve1", "qemu", 101, "web")).rejects.toThrow("hote");
    await expect(bad("gen-id", "../x", "qemu", 101, "web")).rejects.toThrow("noeud");
    await expect(bad("gen-id", "pve1", "disk", 101, "web")).rejects.toThrow("type");
    await expect(bad("gen-id", "pve1", "qemu", 0, "web")).rejects.toThrow("vmid");
    await expect(bad("gen-id", "pve1", "qemu", 101, "")).rejects.toThrow("nom");
    await expect(bad("gen-id", "pve1", "qemu", 101, "a\nb")).rejects.toThrow("nom");
    await expect(bad("gen-id", "pve1", "qemu", 101, "x".repeat(201))).rejects.toThrow("nom");
    expect(h.consoleDetach).not.toHaveBeenCalled();
    expect(h.consoles.stopGuest).not.toHaveBeenCalled();
  });
});

describe("hostsTest", () => {
  it("makes no authenticated request when the certificate is untrusted and unpinned", async () => {
    const h = harness({ probe: tlsOk({ trusted: false, error: "SELF_SIGNED" }) });
    const r = (await h.call(IPC.hostsTest, draft())) as { ok: boolean; tls?: TlsProbe; error?: string };
    expect(r.ok).toBe(false);
    expect(r.tls?.fingerprint).toBe(FP);
    expect(r.error).toBe("certificat non reconnu");
    expect(h.created).toHaveLength(0);
    expect(h.requests).toHaveLength(0);
  });

  it("refuses when the pinned fingerprint differs from the presented one", async () => {
    const h = harness({ probe: tlsOk({ trusted: false, fingerprint: FP2 }) });
    const r = (await h.call(IPC.hostsTest, draft({ tlsFingerprint: FP }))) as { ok: boolean; error?: string };
    expect(r.ok).toBe(false);
    expect(r.error).toContain("certificat change");
    expect(r.error).toContain(FP2);
    expect(h.requests).toHaveLength(0);
  });

  it("returns the version through a pinned transport when the fingerprint matches", async () => {
    const h = harness({ probe: tlsOk({ trusted: false }), request: () => ({ version: "8.2.4" }) });
    const lower = FP.toLowerCase().replaceAll(":", "");
    const r = (await h.call(IPC.hostsTest, draft({ tlsFingerprint: lower }))) as { ok: boolean; version?: string };
    expect(r).toMatchObject({ ok: true, version: "8.2.4" });
    expect(h.created[0]?.fp).toBe(FP);
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/version" });
  });

  it("uses the stored secret for an existing host with an empty draft secret", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    const r = (await h.call(IPC.hostsTest, draft({ id: "gen-id", tokenSecret: "" }))) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(h.requests[0]?.secret).toBe(SECRET);
  });

  it("never sends the stored secret to a changed address, port or token id", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    for (const over of [{ address: "evil.example" }, { port: 9999 }, { tokenId: "other@pam!x" }]) {
      const r = (await h.call(IPC.hostsTest, draft({ id: "gen-id", tokenSecret: "", ...over }))) as {
        ok: boolean;
        error?: string;
      };
      expect(r).toMatchObject({ ok: false, error: "secret du jeton requis" });
    }
    expect(h.requests).toHaveLength(0);
    expect(h.created).toHaveLength(0);
    const renewed = (await h.call(IPC.hostsTest, draft({ id: "gen-id", tokenSecret: "", tlsFingerprint: FP }))) as {
      ok: boolean;
    };
    expect(renewed.ok).toBe(true);
  });

  it("fails without a secret, and never echoes the secret in an error", async () => {
    const h = harness({
      request: () => {
        throw new PveError(`denied for ${SECRET}`, 401);
      },
    });
    const none = (await h.call(IPC.hostsTest, draft({ tokenSecret: "" }))) as { ok: boolean; error?: string };
    expect(none.ok).toBe(false);
    const r = (await h.call(IPC.hostsTest, draft())) as { ok: boolean; error?: string };
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("reports an unreachable host", async () => {
    const h = harness({ probe: new Error("connect ECONNREFUSED") });
    const r = (await h.call(IPC.hostsTest, draft())) as { ok: boolean; error?: string };
    expect(r).toMatchObject({ ok: false, error: "connect ECONNREFUSED" });
  });
});

describe("guestAction", () => {
  const setup = async (answer: unknown = UPID) => {
    const h = harness({ request: () => answer });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    return h;
  };

  it.each(["suspend", "resume"])("refuses %s for a container without any request", async (a) => {
    const h = await setup();
    await expect(h.call(IPC.guestAction, "gen-id", "pve1", "lxc", 100, a)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
    await h.call(IPC.guestAction, "gen-id", "pve1", "qemu", 100, a);
    expect(h.requests).toHaveLength(1);
  });

  it("posts the action and returns the UPID", async () => {
    const h = await setup();
    expect(await h.call(IPC.guestAction, "gen-id", "pve1", "qemu", 100, "start")).toBe(UPID);
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/qemu/100/status/start" });
  });

  it.each([
    ["node ../x", ["gen-id", "../x", "qemu", 100, "start"]],
    ["vmid 5", ["gen-id", "pve1", "qemu", 5, "start"]],
    ["action delete", ["gen-id", "pve1", "qemu", 100, "delete"]],
    ["type node", ["gen-id", "pve1", "node", 100, "start"]],
    ["unknown host", ["nope", "pve1", "qemu", 100, "start"]],
  ])("refuses %s without any request", async (_n, args) => {
    const h = await setup();
    await expect(h.call(IPC.guestAction, ...args)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("rejects a non-UPID answer", async () => {
    const h = await setup("whatever");
    await expect(h.call(IPC.guestAction, "gen-id", "pve1", "qemu", 100, "start")).rejects.toThrow();
  });
});

describe("snapshots", () => {
  const setup = async (answer: unknown = UPID) => {
    const h = harness({ request: () => answer });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    return h;
  };
  const base = ["gen-id", "pve1", "qemu", 100] as const;
  const head: [string, unknown[]][] = [
    ["unknown host", ["nope", "pve1", "qemu", 100]],
    ["node ../x", ["gen-id", "../x", "qemu", 100]],
    ["type foo", ["gen-id", "pve1", "foo", 100]],
    ["vmid 99", ["gen-id", "pve1", "qemu", 99]],
  ];
  const withName: [string, string, unknown[]][] = [
    ["create", IPC.snapshotCreate, ["", false]],
    ["rollback", IPC.snapshotRollback, []],
    ["delete", IPC.snapshotDelete, []],
  ];
  const badNames = ["current", "1abc", "a/b", "a;b", "../x", "a\nb"];

  describe.each([["list", IPC.snapshotList, []] as [string, string, unknown[]], ...withName])("%s", (_n, ch, tail) => {
    const extra = ch === IPC.snapshotList ? [] : ["snap1", ...tail];
    it.each(head)("refuses %s without any request", async (_m, h0) => {
      const h = await setup();
      await expect(h.call(ch, ...h0, ...extra)).rejects.toThrow();
      expect(h.requests).toHaveLength(0);
    });
  });

  describe.each(withName)("%s name", (_n, ch, tail) => {
    it.each(badNames)("refuses name %j without any request", async (bad) => {
      const h = await setup();
      await expect(h.call(ch, ...base, bad, ...tail)).rejects.toThrow();
      expect(h.requests).toHaveLength(0);
    });
  });

  it("lists with the exact path", async () => {
    const h = await setup([{ name: "current" }, { name: "s1", snaptime: 1 }]);
    const r = (await h.call(IPC.snapshotList, ...base)) as { name: string }[];
    expect(r.map((s) => s.name)).toEqual(["s1"]);
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/nodes/pve1/qemu/100/snapshot" });
  });

  it("creates on qemu with vmstate 1 and a description", async () => {
    const h = await setup();
    expect(await h.call(IPC.snapshotCreate, ...base, "snap1", "avant maj", true)).toBe(UPID);
    expect(h.requests[0]).toMatchObject({
      m: "POST",
      p: "/nodes/pve1/qemu/100/snapshot",
      q: { snapname: "snap1", description: "avant maj", vmstate: 1 },
    });
  });

  it("does not send vmstate for lxc nor an empty description", async () => {
    const h = await setup();
    await h.call(IPC.snapshotCreate, "gen-id", "pve1", "lxc", 100, "snap1", "", true);
    expect(h.requests[0]?.q).toEqual({ snapname: "snap1" });
    await h.call(IPC.snapshotCreate, ...base, "snap1", "", false);
    expect(h.requests[1]?.q).toEqual({ snapname: "snap1" });
  });

  it("refuses a bad description or vmstate type without any request", async () => {
    const h = await setup();
    await expect(h.call(IPC.snapshotCreate, ...base, "snap1", "a\u0000", false)).rejects.toThrow();
    await expect(h.call(IPC.snapshotCreate, ...base, "snap1", 5, false)).rejects.toThrow();
    await expect(h.call(IPC.snapshotCreate, ...base, "snap1", "", "yes")).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("rolls back and deletes with the exact paths", async () => {
    const h = await setup();
    expect(await h.call(IPC.snapshotRollback, "gen-id", "pve1", "lxc", 101, "snap1")).toBe(UPID);
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/lxc/101/snapshot/snap1/rollback" });
    expect(await h.call(IPC.snapshotDelete, ...base, "snap1")).toBe(UPID);
    expect(h.requests[1]).toMatchObject({ m: "DELETE", p: "/nodes/pve1/qemu/100/snapshot/snap1" });
  });

  it.each([IPC.snapshotCreate, IPC.snapshotRollback, IPC.snapshotDelete])(
    "%s rejects a non-UPID answer",
    async (ch) => {
      const h = await setup("whatever");
      const extra = ch === IPC.snapshotCreate ? ["snap1", "", false] : ["snap1"];
      await expect(h.call(ch, ...base, ...extra)).rejects.toThrow("reponse inattendue de Proxmox");
    },
  );
});

describe("tasks", () => {
  it("reads the status of a validated UPID with the UPID encoded", async () => {
    const h = harness({ request: () => ({ status: "stopped", exitstatus: "OK", extra: 1 }) });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    expect(await h.call(IPC.taskStatus, "gen-id", "pve1", UPID)).toEqual({ status: "stopped", exitstatus: "OK" });
    expect(h.requests[0]?.p).toBe(`/nodes/pve1/tasks/${encodeURIComponent(UPID)}/status`);
    await expect(h.call(IPC.taskStatus, "gen-id", "pve1", "../x")).rejects.toThrow();
    await expect(h.call(IPC.taskStatus, "gen-id", "../x", UPID)).rejects.toThrow();
  });

  it("reads the log with limit 500 and keeps well-formed lines", async () => {
    const h = harness({ request: () => [{ n: 1, t: "a" }, { n: "x" }, null, { n: 2, t: "b" }] });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    expect(await h.call(IPC.taskLog, "gen-id", "pve1", UPID, 3)).toEqual([
      { n: 1, t: "a" },
      { n: 2, t: "b" },
    ]);
    expect(h.requests[0]?.q).toEqual({ start: 3, limit: 500 });
    await expect(h.call(IPC.taskLog, "gen-id", "pve1", UPID, -1)).rejects.toThrow();
  });

  it("drops the placeholder PVE returns for an empty log, but only when alone", async () => {
    const h = harness({ request: () => [{ n: 1, t: "no content" }] });
    await h.call(IPC.hostsSave, draft());
    expect(await h.call(IPC.taskLog, "gen-id", "pve1", UPID, 0)).toEqual([]);
    const h2 = harness({
      request: () => [
        { n: 1, t: "no content" },
        { n: 2, t: "b" },
      ],
    });
    await h2.call(IPC.hostsSave, draft());
    expect(await h2.call(IPC.taskLog, "gen-id", "pve1", UPID, 0)).toHaveLength(2);
  });
});

describe("watch", () => {
  it("selects and refreshes through the watcher", async () => {
    const h = harness();
    await h.call(IPC.watchSelect, "a");
    await h.call(IPC.watchSelect, null);
    expect(h.watcher.select).toHaveBeenNthCalledWith(1, "a");
    expect(h.watcher.select).toHaveBeenNthCalledWith(2, undefined);
    await h.call(IPC.watchRefresh);
    expect(h.watcher.refresh).toHaveBeenCalled();
  });
});

describe("backups", () => {
  const VQ = "local:backup/vzdump-qemu-101-2026_11_24-10_00_00.vma.zst";
  const VL = "nas:backup/vzdump-lxc-200-2026_11_24-10_00_00.tar.zst";
  const setup = async (answer: unknown = UPID) => {
    const h = harness({ request: () => answer });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    return h;
  };
  const ropts = { vmid: 101, force: false, start: false };
  const nopts = { storage: "local", mode: "snapshot", compress: "zstd" };

  it("lists backup storages with content and enabled filters", async () => {
    const h = await setup([{ storage: "local", avail: 1, total: 2, junk: 1 }, { nope: 1 }]);
    expect(await h.call(IPC.backupStorages, "gen-id", "pve1")).toEqual([{ storage: "local", avail: 1, total: 2 }]);
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/nodes/pve1/storage", q: { content: "backup", enabled: 1 } });
    await expect(h.call(IPC.backupStorages, "gen-id", "../x")).rejects.toThrow("noeud invalide");
    await expect(h.call(IPC.backupStorages, "nope", "pve1")).rejects.toThrow();
  });

  it("lists backups of a storage", async () => {
    const h = await setup([{ volid: VQ, content: "backup", ctime: 1 }]);
    const r = (await h.call(IPC.backupList, "gen-id", "pve1", "local")) as { volid: string }[];
    expect(r[0]?.volid).toBe(VQ);
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/nodes/pve1/storage/local/content", q: { content: "backup" } });
    h.requests.length = 0;
    await expect(h.call(IPC.backupList, "gen-id", "pve1", "../x")).rejects.toThrow("stockage invalide");
    expect(h.requests).toHaveLength(0);
  });

  it("backupNow posts vzdump and omits empty notes", async () => {
    const h = await setup();
    expect(await h.call(IPC.backupNow, "gen-id", "pve1", 100, { ...nopts, notes: "avant maj" })).toBe(UPID);
    expect(h.requests[0]).toMatchObject({
      m: "POST",
      p: "/nodes/pve1/vzdump",
      q: { vmid: 100, storage: "local", mode: "snapshot", compress: "zstd", "notes-template": "avant maj" },
    });
    await h.call(IPC.backupNow, "gen-id", "pve1", 100, nopts);
    expect(h.requests[1]?.q).not.toHaveProperty("notes-template");
  });

  it("backupNow escapes backslash and newline in notes", async () => {
    const h = await setup();
    await h.call(IPC.backupNow, "gen-id", "pve1", 100, { ...nopts, notes: "a\\b\nc" });
    expect(h.requests[0]?.q).toMatchObject({ "notes-template": "a\\\\b\\nc" });
  });

  it("backupNow refuses notes over 1024 characters once escaped", async () => {
    const h = await setup();
    await h.call(IPC.backupNow, "gen-id", "pve1", 100, { ...nopts, notes: "a".repeat(1024) });
    await expect(
      h.call(IPC.backupNow, "gen-id", "pve1", 100, { ...nopts, notes: `${"a".repeat(1023)}\n` }),
    ).rejects.toThrow("notes trop longues");
    expect(h.requests).toHaveLength(1);
  });

  it.each([
    ["vmid", [99, nopts]],
    ["opts null", [100, null]],
    ["storage", [100, { ...nopts, storage: "a/b" }]],
    ["mode", [100, { ...nopts, mode: "live" }]],
    ["compress", [100, { ...nopts, compress: "bz2" }]],
    ["notes", [100, { ...nopts, notes: "a\u0000" }]],
    ["notes type", [100, { ...nopts, notes: 5 }]],
  ])("backupNow rejects bad %s without request", async (_n, args) => {
    const h = await setup();
    await expect(h.call(IPC.backupNow, "gen-id", "pve1", ...(args as unknown[]))).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("backupDelete encodes the volid and takes the storage before the colon", async () => {
    const h = await setup();
    expect(await h.call(IPC.backupDelete, "gen-id", "pve1", VQ)).toBe(UPID);
    expect(h.requests[0]).toMatchObject({
      m: "DELETE",
      p: `/nodes/pve1/storage/local/content/${encodeURIComponent(VQ)}`,
    });
    await expect(h.call(IPC.backupDelete, "gen-id", "pve1", "local:iso/x.iso")).rejects.toThrow("volid invalide");
    expect(h.requests).toHaveLength(1);
  });

  it("backupDelete returns null for an empty answer and refuses other answers", async () => {
    expect(await (await setup(null)).call(IPC.backupDelete, "gen-id", "pve1", VQ)).toBeNull();
    await expect((await setup("zzz")).call(IPC.backupDelete, "gen-id", "pve1", VQ)).rejects.toThrow(
      "reponse inattendue de Proxmox",
    );
  });

  it("restores a qemu backup from the volid type", async () => {
    const h = await setup();
    expect(await h.call(IPC.backupRestore, "gen-id", "pve1", VQ, ropts)).toBe(UPID);
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/qemu", q: { vmid: 101, archive: VQ } });
    expect(h.requests[0]?.q).not.toHaveProperty("force");
    expect(h.requests[0]?.q).not.toHaveProperty("start");
    expect(h.requests[0]?.q).not.toHaveProperty("storage");
  });

  it("restores an lxc backup with ostemplate and restore", async () => {
    const h = await setup();
    await h.call(IPC.backupRestore, "gen-id", "pve1", VL, {
      vmid: 200,
      storage: "local-lvm",
      force: true,
      start: true,
    });
    expect(h.requests[0]).toMatchObject({
      m: "POST",
      p: "/nodes/pve1/lxc",
      q: { vmid: 200, ostemplate: VL, restore: 1, storage: "local-lvm", force: 1, start: 1 },
    });
    expect(h.requests[0]?.q).not.toHaveProperty("archive");
  });

  it.each([
    ["volid", ["local:iso/x.iso", ropts]],
    ["vmid", [VQ, { ...ropts, vmid: 5 }]],
    ["opts", [VQ, null]],
    ["storage", [VQ, { ...ropts, storage: "a/b" }]],
    ["force", [VQ, { ...ropts, force: 1 }]],
    ["start", [VQ, { ...ropts, start: "yes" }]],
  ])("backupRestore rejects bad %s without request", async (_n, args) => {
    const h = await setup();
    await expect(h.call(IPC.backupRestore, "gen-id", "pve1", ...(args as unknown[]))).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it.each([IPC.backupNow, IPC.backupRestore])("%s rejects a non-UPID answer", async (ch) => {
    const h = await setup("whatever");
    const args = ch === IPC.backupNow ? [100, nopts] : [VQ, ropts];
    await expect(h.call(ch, "gen-id", "pve1", ...args)).rejects.toThrow("reponse inattendue de Proxmox");
  });

  it("nextVmid accepts a number or numeric text", async () => {
    expect(await (await setup("102")).call(IPC.nextVmid, "gen-id")).toBe(102);
    const h = await setup(103);
    expect(await h.call(IPC.nextVmid, "gen-id")).toBe(103);
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/cluster/nextid" });
    await expect((await setup("abc")).call(IPC.nextVmid, "gen-id")).rejects.toThrow();
    await expect((await setup("12")).call(IPC.nextVmid, "gen-id")).rejects.toThrow();
    await expect((await setup(null)).call(IPC.nextVmid, "gen-id")).rejects.toThrow();
  });

  it("jobsList parses /cluster/backup", async () => {
    const h = await setup([{ id: "j1", schedule: "sun 01:00", storage: "local", all: 1 }]);
    const r = (await h.call(IPC.jobsList, "gen-id")) as { id: string; all: boolean }[];
    expect(r[0]).toMatchObject({ id: "j1", all: true });
    expect(h.requests[0]).toMatchObject({ m: "GET", p: "/cluster/backup" });
  });

  const jd = {
    enabled: true,
    schedule: "sun 01:00",
    storage: "local",
    all: false,
    vmids: [100],
    mode: "snapshot",
    compress: "zstd",
    retention: { "keep-last": 3 },
  };

  it("jobSave posts without id and puts with id", async () => {
    const h = await setup(null);
    await h.call(IPC.jobSave, "gen-id", jd);
    expect(h.requests[0]).toMatchObject({
      m: "POST",
      p: "/cluster/backup",
      q: { schedule: "sun 01:00", storage: "local", vmid: "100", "prune-backups": "keep-last=3", enabled: 1 },
    });
    expect(h.requests[0]?.q).not.toHaveProperty("id");
    await h.call(IPC.jobSave, "gen-id", { ...jd, id: "backup-ab_1" });
    expect(h.requests[1]).toMatchObject({ m: "PUT", p: "/cluster/backup/backup-ab_1" });
    expect(h.requests[1]?.q).not.toHaveProperty("id");
  });

  it.each([
    ["all false and no vmids", { ...jd, vmids: [] }],
    ["draft null", null],
    ["schedule", { ...jd, schedule: "$(x)" }],
    ["storage", { ...jd, storage: "a/b" }],
    ["mode", { ...jd, mode: "live" }],
    ["compress", { ...jd, compress: "bz2" }],
    ["vmids not array", { ...jd, vmids: "100" }],
    ["vmid", { ...jd, vmids: [100, 5] }],
    ["comment", { ...jd, comment: "a\u0000" }],
    ["comment multiligne", { ...jd, comment: "a\nb" }],
    ["retention", { ...jd, retention: { "keep-foo": 1 } }],
    ["retention null", { ...jd, retention: null }],
    ["enabled", { ...jd, enabled: 1 }],
    ["all", { ...jd, all: 1 }],
    ["id", { ...jd, id: "a/b" }],
  ])("jobSave rejects bad %s without request", async (_n, d) => {
    const h = await setup(null);
    await expect(h.call(IPC.jobSave, "gen-id", d)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("jobSave PUT clears absent optional keys, POST never sends delete", async () => {
    const h = await setup(null);
    await h.call(IPC.jobSave, "gen-id", { ...jd, retention: {} });
    expect(h.requests[0]?.q).not.toHaveProperty("delete");
    await h.call(IPC.jobSave, "gen-id", { ...jd, id: "j1", retention: {} });
    expect(h.requests[1]?.q).toMatchObject({ delete: "prune-backups,comment,all" });
    await h.call(IPC.jobSave, "gen-id", { ...jd, id: "j1", all: true, vmids: [], comment: "x" });
    expect(h.requests[2]?.q).toMatchObject({ delete: "vmid" });
    await h.call(IPC.jobSave, "gen-id", { ...jd, id: "j1", comment: "x" });
    expect(h.requests[3]?.q).toMatchObject({ delete: "all" });
    await h.call(IPC.jobSave, "gen-id", {
      ...jd,
      id: "j1",
      comment: "x",
      all: true,
      vmids: [],
      retention: { "keep-last": 1 },
    });
    expect(h.requests[4]?.q).toMatchObject({ delete: "vmid" });
    await h.call(IPC.jobSave, "gen-id", { ...jd, id: "j1", comment: "x" });
    expect(h.requests[5]?.q).toMatchObject({ delete: "all" });
  });

  it("jobSave accepts all true with empty vmids", async () => {
    const h = await setup(null);
    await h.call(IPC.jobSave, "gen-id", { ...jd, all: true, vmids: [] });
    expect(h.requests[0]?.q).toMatchObject({ all: 1 });
  });

  it("jobDelete encodes the id and validates it", async () => {
    const h = await setup(null);
    await h.call(IPC.jobDelete, "gen-id", "backup-ab_1");
    expect(h.requests[0]).toMatchObject({ m: "DELETE", p: "/cluster/backup/backup-ab_1" });
    await expect(h.call(IPC.jobDelete, "gen-id", "../x")).rejects.toThrow("id de job invalide");
    expect(h.requests).toHaveLength(1);
  });
});

describe("guestConfig and nodeCaps", () => {
  const setup = async (request: (m: string, p: string, q?: unknown) => unknown) => {
    const h = harness({ request });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    return h;
  };

  it("reads config for the digest and pending for the entries", async () => {
    const h = await setup((_m, p) =>
      p.endsWith("/pending") ? [{ key: "cores", value: 2, pending: 4 }] : { digest: "d".repeat(40), cores: 2 },
    );
    const c = (await h.call(IPC.guestConfig, "gen-id", "pve1", "qemu", 101)) as {
      digest: string;
      entries: unknown[];
    };
    expect(c.digest).toBe("d".repeat(40));
    expect(c.entries).toEqual([{ key: "cores", value: "2", pending: "4", delete: false }]);
    expect(h.requests.map((r) => `${r.m} ${r.p}`).sort()).toEqual([
      "GET /nodes/pve1/qemu/101/config",
      "GET /nodes/pve1/qemu/101/pending",
    ]);
  });

  it.each([
    ["type foo", ["gen-id", "pve1", "foo", 101]],
    ["vmid 99", ["gen-id", "pve1", "qemu", 99]],
    ["node ../x", ["gen-id", "../x", "qemu", 101]],
    ["unknown host", ["nope", "pve1", "qemu", 101]],
  ])("guestConfig refuses %s without any request", async (_n, args) => {
    const h = await setup(() => ({}));
    await expect(h.call(IPC.guestConfig, ...args)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  const answer = (_m: string, p: string, q?: unknown): unknown => {
    if (p === "/nodes/pve1/network") return [{ iface: "vmbr0" }, { iface: "vmbr1" }];
    if (p === "/nodes/pve1/storage")
      return [
        { storage: "local-lvm", content: "images,rootdir", avail: 100 },
        { storage: "local", content: "iso,vztmpl,backup" },
      ];
    if (p === "/nodes/pve1/storage/local/content") {
      const content = (q as { content?: string } | undefined)?.content;
      if (content === "vztmpl") return [{ volid: "local:vztmpl/d.tar.zst" }];
      return [{ volid: "local:iso/a.iso" }];
    }
    if (p === "/nodes/pve1/capabilities/qemu/cpu") return [{ name: "host" }, { name: "max" }];
    if (p === "/nodes/pve1/capabilities/qemu/machines") return [{ id: "q35" }, { id: "pc-i440fx-9.0" }];
    if (p === "/cluster/status")
      return [
        { type: "cluster", name: "c" },
        { type: "node", name: "pve1" },
      ];
    throw new Error("unexpected");
  };

  it("collects every field", async () => {
    const h = await setup(answer);
    const c = (await h.call(IPC.nodeCaps, "gen-id", "pve1")) as Record<string, unknown>;
    expect(c).toEqual({
      bridges: ["vmbr0", "vmbr1"],
      storages: [
        { storage: "local-lvm", content: ["images", "rootdir"], avail: 100 },
        { storage: "local", content: ["iso", "vztmpl", "backup"] },
      ],
      isos: ["local:iso/a.iso"],
      templates: ["local:vztmpl/d.tar.zst"],
      cpuModels: ["host", "max"],
      machines: ["q35", "pc-i440fx-9.0"],
      clusterNodes: ["pve1"],
    });
    expect(h.requests.every((r) => r.m === "GET")).toBe(true);
  });

  it("gives an empty field for a failing sub-call and fills the others", async () => {
    const h = await setup((m, p, q) => {
      if (p === "/cluster/status") throw new PveError("interdit", 403);
      return answer(m, p, q);
    });
    const c = (await h.call(IPC.nodeCaps, "gen-id", "pve1")) as { clusterNodes: string[]; bridges: string[] };
    expect(c.clusterNodes).toEqual([]);
    expect(c.bridges).toEqual(["vmbr0", "vmbr1"]);
  });

  it("refuses a bad node without any request", async () => {
    const h = await setup(answer);
    await expect(h.call(IPC.nodeCaps, "gen-id", "../x")).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });
});

describe("guestConfigSet and diskResize", () => {
  const D = "d".repeat(40);
  const setup = async (request: (m: string, p: string, q?: unknown) => unknown) => {
    const h = harness({ request });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    return h;
  };
  const UPID = "UPID:pve1:000A1B2C:0123ABCD:65F00000:qmconfig:101:root@pam!t:";

  it("refuses a missing or malformed digest without any request", async () => {
    const h = await setup(() => null);
    for (const d of [undefined, "", "abc", "D".repeat(40)])
      await expect(h.call(IPC.guestConfigSet, "gen-id", "pve1", "qemu", 101, { cores: "2" }, [], d)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("refuses an invalid change before any request", async () => {
    const h = await setup(() => null);
    await expect(h.call(IPC.guestConfigSet, "gen-id", "pve1", "qemu", 101, { args: "-x" }, [], D)).rejects.toThrow();
    await expect(h.call(IPC.guestConfigSet, "gen-id", "pve1", "foo", 101, { cores: "2" }, [], D)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("sends a PUT for lxc and returns null", async () => {
    const h = await setup(() => null);
    const r = await h.call(IPC.guestConfigSet, "gen-id", "pve1", "lxc", 102, { cores: "2" }, ["swap", "unused0"], D);
    expect(r).toBeNull();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({
      m: "PUT",
      p: "/nodes/pve1/lxc/102/config",
      q: { cores: "2", delete: "swap,unused0", digest: D },
    });
  });

  it("sends a POST for qemu and returns the UPID", async () => {
    const h = await setup(() => UPID);
    const r = await h.call(IPC.guestConfigSet, "gen-id", "pve1", "qemu", 101, { memory: "4096" }, [], D);
    expect(r).toBe(UPID);
    expect(h.requests[0]).toMatchObject({
      m: "POST",
      p: "/nodes/pve1/qemu/101/config",
      q: { memory: "4096", digest: D },
    });
    expect(h.requests[0]?.q).not.toHaveProperty("delete");
  });

  it("returns null for a qemu write that gives no task", async () => {
    const h = await setup(() => null);
    expect(await h.call(IPC.guestConfigSet, "gen-id", "pve1", "qemu", 101, { memory: "4096" }, [], D)).toBeNull();
  });

  it("resizes with +<n>G", async () => {
    const h = await setup(() => UPID);
    const r = await h.call(IPC.diskResize, "gen-id", "pve1", "qemu", 101, "scsi0", 10);
    expect(r).toBe(UPID);
    expect(h.requests[0]).toMatchObject({
      m: "PUT",
      p: "/nodes/pve1/qemu/101/resize",
      q: { disk: "scsi0", size: "+10G" },
    });
  });

  it.each([
    ["gib 0", "qemu", "scsi0", 0],
    ["gib 65537", "qemu", "scsi0", 65537],
    ["gib 1.5", "qemu", "scsi0", 1.5],
    ["gib string", "qemu", "scsi0", "5"],
    ["net key", "qemu", "net0", 5],
    ["unused key", "qemu", "unused0", 5],
    ["qemu rootfs", "qemu", "rootfs", 5],
    ["lxc scsi", "lxc", "scsi0", 5],
  ])("diskResize refuses %s without any request", async (_n, type, disk, gib) => {
    const h = await setup(() => null);
    await expect(h.call(IPC.diskResize, "gen-id", "pve1", type, 101, disk, gib)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("resizes lxc rootfs", async () => {
    const h = await setup(() => null);
    expect(await h.call(IPC.diskResize, "gen-id", "pve1", "lxc", 102, "rootfs", 2)).toBeNull();
    expect(h.requests[0]).toMatchObject({
      m: "PUT",
      p: "/nodes/pve1/lxc/102/resize",
      q: { disk: "rootfs", size: "+2G" },
    });
  });
});

describe("create, clone, template, destroy, migrate", () => {
  const setup = async (answer: unknown = UPID) => {
    const h = harness({ request: () => answer });
    await h.call(IPC.hostsSave, draft());
    h.requests.length = 0;
    return h;
  };
  const vm = {
    vmid: 150,
    name: "test-vm",
    ostype: "l26",
    iso: "local:iso/x.iso",
    disk: { storage: "local-lvm", gib: 32 },
    cores: 2,
    sockets: 1,
    cpu: "x86-64-v2-AES",
    memory: 2048,
    bridge: "vmbr0",
    scsihw: "virtio-scsi-single",
    agent: true,
    start: false,
  };
  const ct = {
    vmid: 200,
    hostname: "test-ct",
    template: "local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst",
    rootfs: { storage: "local-lvm", gib: 8 },
    cores: 1,
    memory: 512,
    swap: 512,
    bridge: "vmbr0",
    ip: "dhcp",
    unprivileged: true,
    nesting: false,
    start: false,
  };

  it("vmCreate with an iso sends the exact body", async () => {
    const h = await setup();
    expect(await h.call(IPC.vmCreate, "gen-id", "pve1", vm)).toBe(UPID);
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/qemu" });
    expect(h.requests[0]?.q).toEqual({
      vmid: 150,
      name: "test-vm",
      ostype: "l26",
      cores: 2,
      sockets: 1,
      cpu: "x86-64-v2-AES",
      memory: 2048,
      scsihw: "virtio-scsi-single",
      scsi0: "local-lvm:32,discard=on,ssd=1,iothread=1",
      ide2: "local:iso/x.iso,media=cdrom",
      net0: "virtio,bridge=vmbr0",
      boot: "order=scsi0;ide2;net0",
      agent: 1,
    });
  });

  it("vmCreate without iso, with options and start", async () => {
    const h = await setup();
    const { iso: _i, ...noIso } = vm;
    await h.call(IPC.vmCreate, "gen-id", "pve1", {
      ...noIso,
      scsihw: "lsi",
      vlan: 20,
      balloon: 512,
      machine: "q35",
      bios: "ovmf",
      agent: false,
      start: true,
    });
    const q = h.requests[0]?.q as Record<string, unknown>;
    expect(q.scsi0).toBe("local-lvm:32");
    expect(q).not.toHaveProperty("ide2");
    expect(q).not.toHaveProperty("agent");
    expect(q.boot).toBe("order=scsi0;net0");
    expect(q.net0).toBe("virtio,bridge=vmbr0,tag=20");
    expect(q).toMatchObject({ balloon: 512, machine: "q35", bios: "ovmf", start: 1 });
  });

  it.each([
    ["vmid 99", { vmid: 99 }],
    ["name", { name: "bad name" }],
    ["ostype", { ostype: "linux" }],
    ["scsihw", { scsihw: "x" }],
    ["cpu", { cpu: "a,b" }],
    ["machine", { machine: "pc;x" }],
    ["bios", { bios: "efi" }],
    ["iso", { iso: "local:iso/../x.iso" }],
    ["disk gib", { disk: { storage: "local-lvm", gib: 0 } }],
    ["disk storage", { disk: { storage: "a/b", gib: 8 } }],
    ["cores", { cores: 129 }],
    ["sockets", { sockets: 5 }],
    ["memory", { memory: 8 }],
    ["balloon", { balloon: -1 }],
    ["bridge", { bridge: "vmbr0,x=1" }],
    ["vlan", { vlan: 4095 }],
    ["agent", { agent: 1 }],
    ["start", { start: "yes" }],
  ])("vmCreate rejects bad %s without request", async (_n, over) => {
    const h = await setup();
    await expect(h.call(IPC.vmCreate, "gen-id", "pve1", { ...vm, ...over })).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("vmCreate rejects a non-object draft and a non-UPID answer", async () => {
    const h = await setup();
    await expect(h.call(IPC.vmCreate, "gen-id", "pve1", null)).rejects.toThrow();
    await expect((await setup("x")).call(IPC.vmCreate, "gen-id", "pve1", vm)).rejects.toThrow();
  });

  it("ctCreate sends the password in the body and logs nothing", async () => {
    const spies = [Common.logger.debug, Common.logger.info, Common.logger.warn, Common.logger.error].map((f) =>
      vi.mocked(f),
    );
    for (const sp of spies) sp.mockClear();
    const con = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const h = await setup();
    const res = await h.call(IPC.ctCreate, "gen-id", "pve1", {
      ...ct,
      ip: "10.0.0.50/24",
      gw: "10.0.0.1",
      vlan: 10,
      nesting: true,
      password: PW,
      sshKeys: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc u@h",
      start: true,
    });
    expect(res).toBe(UPID);
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/lxc" });
    expect(h.requests[0]?.q).toEqual({
      vmid: 200,
      hostname: "test-ct",
      ostemplate: ct.template,
      rootfs: "local-lvm:8",
      cores: 1,
      memory: 512,
      swap: 512,
      net0: "name=eth0,bridge=vmbr0,ip=10.0.0.50/24,gw=10.0.0.1,tag=10",
      unprivileged: 1,
      features: "nesting=1",
      password: PW,
      "ssh-public-keys": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc u@h",
      start: 1,
    });
    expect(JSON.stringify(res)).not.toContain(PW);
    for (const sp of [...spies, ...con]) expect(JSON.stringify(sp.mock.calls)).not.toContain(PW);
    vi.restoreAllMocks();
  });

  it("ctCreate omits optional keys and an empty password", async () => {
    const h = await setup();
    await h.call(IPC.ctCreate, "gen-id", "pve1", { ...ct, password: "", sshKeys: "", unprivileged: false });
    const q = h.requests[0]?.q as Record<string, unknown>;
    expect(q).not.toHaveProperty("password");
    expect(q).not.toHaveProperty("ssh-public-keys");
    expect(q).not.toHaveProperty("features");
    expect(q).not.toHaveProperty("start");
    expect(q.unprivileged).toBe(0);
    expect(q.net0).toBe("name=eth0,bridge=vmbr0,ip=dhcp");
  });

  it("the CT password is never returned, logged or quoted in an error", async () => {
    const spies = [Common.logger.debug, Common.logger.info, Common.logger.warn, Common.logger.error].map((f) =>
      vi.mocked(f),
    );
    for (const sp of spies) sp.mockClear();
    const con = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const seen: string[] = [];
    const attempt = async (h: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown>) => {
      try {
        seen.push(JSON.stringify(await h.call(IPC.ctCreate, "gen-id", "pve1", { ...ct, ...over })));
      } catch (e) {
        seen.push(String((e as Error).message));
        seen.push(String((e as Error).stack ?? ""));
      }
    };
    // Every validation failure, with a valid password and with an invalid one carrying the sentinel.
    const h = await setup();
    const bad: Record<string, unknown>[] = [
      { vmid: 99 },
      { hostname: "-bad" },
      { template: "local:vztmpl/../x" },
      { rootfs: { storage: "a/b", gib: 8 } },
      { cores: 0 },
      { memory: 1 },
      { swap: -1 },
      { bridge: "a,b" },
      { vlan: 4095 },
      { ip: "10.0.0.5" },
      { ip: "dhcp", gw: "10.0.0.1" },
      { unprivileged: 2 },
      { sshKeys: "not a key" },
    ];
    for (const o of bad) {
      await attempt(h, { ...o, password: PW });
    }
    await attempt(h, { password: `${PW}\n` });
    await attempt(h, { password: "x".repeat(300) + PW });
    // A transport failure.
    const h2 = harness({
      request: (m) => {
        if (m === "POST") throw new PveError("HTTP 500", 500);
        return {};
      },
    });
    await h2.call(IPC.hostsSave, draft());
    await attempt(h2, { password: PW });
    // A non-UPID answer and a success.
    await attempt(await setup("x"), { password: PW });
    await attempt(await setup(), { password: PW });
    expect(seen.length).toBeGreaterThan(bad.length);
    expect(seen.some((x) => x.includes("mot de passe invalide"))).toBe(true);
    for (const x of seen) expect(x).not.toContain(PW);
    for (const sp of [...spies, ...con]) expect(JSON.stringify(sp.mock.calls)).not.toContain(PW);
    vi.restoreAllMocks();
  });

  it.each([
    ["vmid 99", { vmid: 99 }],
    ["hostname", { hostname: "-bad" }],
    ["template traversal", { template: "local:vztmpl/../x.tar.gz" }],
    ["rootfs gib", { rootfs: { storage: "local-lvm", gib: 65537 } }],
    ["cores", { cores: 8193 }],
    ["memory", { memory: 15 }],
    ["swap", { swap: -1 }],
    ["ip", { ip: "10.0.0.5" }],
    ["ip injection", { ip: "dhcp,gw=1.1.1.1" }],
    ["gw with dhcp", { gw: "10.0.0.1" }],
    ["gw ipv6", { ip: "10.0.0.5/24", gw: "fe80::1" }],
    ["vlan", { vlan: 0 }],
    ["password short", { password: "abcd" }],
    ["password control", { password: "abc\ndef" }],
    ["sshKeys", { sshKeys: "not a key" }],
    ["unprivileged", { unprivileged: 1 }],
    ["nesting", { nesting: "x" }],
  ])("ctCreate rejects bad %s without request", async (_n, over) => {
    const h = await setup();
    await expect(h.call(IPC.ctCreate, "gen-id", "pve1", { ...ct, ...over })).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  const cd = { newid: 160, name: "copy", full: true };

  it("guestClone qemu sends name, full, storage and target", async () => {
    const h = await setup();
    await h.call(IPC.guestClone, "gen-id", "pve1", "qemu", 100, { ...cd, storage: "local-lvm", target: "pve2" });
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/qemu/100/clone" });
    expect(h.requests[0]?.q).toEqual({ newid: 160, name: "copy", full: 1, storage: "local-lvm", target: "pve2" });
  });

  it("guestClone lxc sends hostname, not name; storage only when full", async () => {
    const h = await setup();
    await h.call(IPC.guestClone, "gen-id", "pve1", "lxc", 200, { ...cd, full: false, storage: "local-lvm" });
    expect(h.requests[0]?.q).toEqual({ newid: 160, hostname: "copy", full: 0 });
  });

  it.each([
    ["newid 99", { newid: 99 }],
    ["name", { name: "a b" }],
    ["full", { full: 1 }],
    ["storage", { storage: "a/b" }],
    ["target", { target: "../x" }],
  ])("guestClone rejects bad %s without request", async (_n, over) => {
    const h = await setup();
    await expect(h.call(IPC.guestClone, "gen-id", "pve1", "qemu", 100, { ...cd, ...over })).rejects.toThrow();
    await expect(h.call(IPC.guestClone, "gen-id", "pve1", "qemu", 100, null)).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });

  it("guestTemplate returns the UPID or null", async () => {
    const h = await setup();
    expect(await h.call(IPC.guestTemplate, "gen-id", "pve1", "qemu", 100)).toBe(UPID);
    expect(h.requests[0]).toMatchObject({ m: "POST", p: "/nodes/pve1/qemu/100/template" });
    expect(await (await setup(null)).call(IPC.guestTemplate, "gen-id", "pve1", "lxc", 200)).toBeNull();
    await expect((await setup("x")).call(IPC.guestTemplate, "gen-id", "pve1", "lxc", 200)).rejects.toThrow();
    await expect(h.call(IPC.guestTemplate, "gen-id", "pve1", "foo", 100)).rejects.toThrow();
  });

  it("guestDestroy sends purge and destroy-unreferenced-disks", async () => {
    const h = await setup();
    expect(await h.call(IPC.guestDestroy, "gen-id", "pve1", "lxc", 200)).toBe(UPID);
    expect(h.requests[0]).toMatchObject({
      m: "DELETE",
      p: "/nodes/pve1/lxc/200",
      q: { purge: 1, "destroy-unreferenced-disks": 1 },
    });
    await expect(h.call(IPC.guestDestroy, "gen-id", "pve1", "lxc", 99)).rejects.toThrow();
  });

  it("guestMigrate sends online for qemu and restart for lxc", async () => {
    const h = await setup();
    await h.call(IPC.guestMigrate, "gen-id", "pve1", "qemu", 100, "pve2", true);
    await h.call(IPC.guestMigrate, "gen-id", "pve1", "lxc", 200, "pve2", true);
    await h.call(IPC.guestMigrate, "gen-id", "pve1", "qemu", 100, "pve2", false);
    expect(h.requests.map((r) => [r.m, r.p, r.q])).toEqual([
      ["POST", "/nodes/pve1/qemu/100/migrate", { target: "pve2", online: 1 }],
      ["POST", "/nodes/pve1/lxc/200/migrate", { target: "pve2", restart: 1 }],
      ["POST", "/nodes/pve1/qemu/100/migrate", { target: "pve2" }],
    ]);
    await expect(h.call(IPC.guestMigrate, "gen-id", "pve1", "qemu", 100, "../x", false)).rejects.toThrow();
    await expect(h.call(IPC.guestMigrate, "gen-id", "pve1", "qemu", 100, "pve2", "yes")).rejects.toThrow();
    await expect(h.call(IPC.guestMigrate, "gen-id", "pve1", "qemu", 100, "pve1", false)).rejects.toThrow();
    expect(h.requests).toHaveLength(3);
  });
});

describe("failover wiring", () => {
  const PVE2 = { node: "pve2", address: "10.0.0.21", fingerprint: FP2 };
  const down = () => {
    throw new PveError("connect ECONNREFUSED", undefined, "connect");
  };

  it("hostsSave keeps learned fallbacks on a name change", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    h.hosts.set("gen-id", { ...h.hosts.get("gen-id")!, primaryNode: "pve1", fallbacks: [PVE2] });
    const saved = (await h.call(
      IPC.hostsSave,
      draft({ id: "gen-id", name: "Renamed", tokenSecret: "" }),
    )) as HostConfig;
    expect(saved).toMatchObject({ name: "Renamed", primaryNode: "pve1", fallbacks: [PVE2] });
    expect(h.hosts.get("gen-id")).toMatchObject({ name: "Renamed", primaryNode: "pve1", fallbacks: [PVE2] });
    await h.call(IPC.hostsSave, draft({ id: "gen-id", name: "Renamed", tokenSecret: "", tlsFingerprint: FP }));
    expect(h.hosts.get("gen-id")).toMatchObject({ tlsFingerprint: FP, primaryNode: "pve1", fallbacks: [PVE2] });
  });

  it("hostsSave drops learned fallbacks on an address change", async () => {
    const h = harness();
    await h.call(IPC.hostsSave, draft());
    for (const over of [{ address: "10.0.0.30" }, { port: 8007 }, { tokenId: "other@pam!x" }]) {
      h.hosts.set("gen-id", { ...h.hosts.get("gen-id")!, primaryNode: "pve1", fallbacks: [PVE2] });
      await h.call(IPC.hostsSave, draft({ id: "gen-id", tokenSecret: "new", ...over }));
      const saved = h.hosts.get("gen-id")!;
      expect(saved).not.toHaveProperty("fallbacks");
      expect(saved).not.toHaveProperty("primaryNode");
    }
  });

  it("maintain learns on the entered node and tries the entered node on a fallback", async () => {
    let primaryUp = true;
    const h = harness({
      request: (_m, p, _q, address) => {
        if (address === "10.0.0.20" && !primaryUp) down();
        if (p === "/cluster/status") {
          return [
            { type: "cluster", name: "c" },
            { type: "node", name: "pve1", ip: "10.0.0.20", online: 1, local: 1 },
            { type: "node", name: "pve2", ip: "10.0.0.21", online: 1, local: 0 },
          ];
        }
        if (p === "/nodes/pve2/certificates/info") return [{ filename: "pve-ssl.pem", fingerprint: FP2 }];
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    expect(h.transports.active("gen-id")).toBeUndefined();
    await h.transports.maintain("gen-id");
    expect(h.registry.setLearned).toHaveBeenCalledWith(
      "gen-id",
      { address: "10.0.0.20", port: 8006, tokenId: "root@pam!freelens" },
      "pve1",
      [PVE2],
    );
    expect(h.hosts.get("gen-id")).toMatchObject({ primaryNode: "pve1", fallbacks: [PVE2] });
    expect(h.transports.active("gen-id")).toMatchObject({ address: "10.0.0.20", primary: true });

    // The entered node dies: the cached transport moves to pve2, learned without a rebuild.
    primaryUp = false;
    const t = await h.transports.get("gen-id");
    await t.request("GET", "/version");
    expect(h.transports.active("gen-id")).toEqual({ node: "pve2", address: "10.0.0.21", primary: false });
    expect(h.transports.warning("gen-id")).toBeUndefined();

    // On a fallback, maintain does not learn, it tries the entered node.
    const learned = vi.mocked(h.registry.setLearned).mock.calls.length;
    h.requests.length = 0;
    await h.transports.maintain("gen-id");
    expect(h.requests.some((r) => r.p === "/cluster/status")).toBe(false);
    expect(h.requests.some((r) => r.address === "10.0.0.20" && r.p === "/version")).toBe(true);
    expect(vi.mocked(h.registry.setLearned).mock.calls.length).toBe(learned);
    expect(h.transports.active("gen-id")?.primary).toBe(false);

    primaryUp = true;
    await h.transports.maintain("gen-id");
    expect(h.transports.active("gen-id")).toMatchObject({ address: "10.0.0.20", primary: true });
  });

  it("maintain behind a load balancer keeps every node and no primaryNode, stable across answering nodes", async () => {
    const FP3 = Array.from({ length: 32 }, () => "EF").join(":");
    let local = "pve1";
    const h = harness({
      request: (_m, p) => {
        if (p === "/cluster/status") {
          return [
            { type: "cluster", name: "c" },
            { type: "node", name: "pve1", ip: "10.0.0.31", online: 1, local: local === "pve1" ? 1 : 0 },
            { type: "node", name: "pve2", ip: "10.0.0.21", online: 1, local: local === "pve2" ? 1 : 0 },
          ];
        }
        if (p === "/nodes/pve1/certificates/info") return [{ filename: "pve-ssl.pem", fingerprint: FP3 }];
        if (p === "/nodes/pve2/certificates/info") return [{ filename: "pve-ssl.pem", fingerprint: FP2 }];
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    const PVE1 = { node: "pve1", address: "10.0.0.31", fingerprint: FP3 };
    await h.transports.maintain("gen-id");
    expect(h.hosts.get("gen-id")).toMatchObject({ fallbacks: [PVE1, PVE2] });
    expect(h.hosts.get("gen-id")).not.toHaveProperty("primaryNode");
    local = "pve2";
    await h.transports.maintain("gen-id");
    const calls = vi.mocked(h.registry.setLearned).mock.calls;
    expect(calls.map((c) => [c[2], c[3]])).toEqual([
      [undefined, [PVE1, PVE2]],
      [undefined, [PVE1, PVE2]],
    ]);
  });

  it("maintain resolves a named host and keeps the entered node when the lookup fails", async () => {
    let ips = ["10.0.0.20"];
    const h = harness({
      lookup: async () => ips,
      request: (_m, p) => {
        if (p === "/cluster/status") {
          return [
            { type: "cluster", name: "c" },
            { type: "node", name: "pve1", ip: "10.0.0.20", online: 1, local: 1 },
            { type: "node", name: "pve2", ip: "10.0.0.21", online: 1, local: 0 },
          ];
        }
        if (p === "/nodes/pve2/certificates/info") return [{ filename: "pve-ssl.pem", fingerprint: FP2 }];
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft({ address: "pve1.example.lan" }));
    await h.transports.maintain("gen-id");
    expect(h.hosts.get("gen-id")).toMatchObject({ primaryNode: "pve1", fallbacks: [PVE2] });
    ips = [];
    await h.transports.maintain("gen-id");
    const calls = vi.mocked(h.registry.setLearned).mock.calls;
    expect(calls.map((c) => c[2])).toEqual(["pve1", "pve1"]);
  });

  it("maintain runs once at a time per host and swallows errors", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let statusReads = 0;
    const h = harness({
      request: async (_m, p) => {
        if (p === "/cluster/status") {
          statusReads++;
          await gate;
          throw new Error("boom");
        }
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    const a = h.transports.maintain("gen-id");
    const b = h.transports.maintain("gen-id");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    release();
    await expect(Promise.all([a, b])).resolves.toEqual([undefined, undefined]);
    expect(statusReads).toBe(1);
    await expect(h.transports.maintain("unknown")).resolves.toBeUndefined();
  });

  it("maintain logs a failure with the host id and message only", async () => {
    const h = harness({
      request: (_m, p) => {
        if (p === "/cluster/status") return [{ type: "node", name: "pve1", ip: "10.0.0.20", online: 1, local: 1 }];
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    // The registry write fails with a message quoting a fingerprint: logged without it.
    vi.mocked(h.registry.setLearned).mockRejectedValueOnce(new Error(`ecriture refusee ${FP2}`));
    await h.transports.maintain("gen-id");
    expect(h.warn.mock.calls).toEqual([["failover maintenance failed for host gen-id: ecriture refusee ***"]]);
    // The secret cannot be read: logged, and the secret value never appears.
    h.transports.invalidate("gen-id");
    h.secrets.delete("gen-id");
    await h.transports.maintain("gen-id");
    expect(h.warn.mock.calls[1]).toEqual([
      "failover maintenance failed for host gen-id: no token secret for host gen-id",
    ]);
    expect(h.warn.mock.calls.flat().join("\n")).not.toContain(SECRET);
    // A maintenance that succeeds logs nothing.
    const ok = harness();
    await ok.call(IPC.hostsSave, draft());
    await ok.transports.maintain("gen-id");
    expect(ok.warn).not.toHaveBeenCalled();
  });

  it("maintain does not learn into an endpoint re-pointed during the read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({
      request: async (_m, p) => {
        if (p === "/cluster/status") {
          await gate;
          return [
            { type: "node", name: "pve1", ip: "10.0.0.20", online: 1, local: 1 },
            { type: "node", name: "pve2", ip: "10.0.0.21", online: 1, local: 0 },
          ];
        }
        if (p === "/nodes/pve2/certificates/info") return [{ filename: "pve-ssl.pem", fingerprint: FP2 }];
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    const run = h.transports.maintain("gen-id");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await h.call(IPC.hostsSave, draft({ id: "gen-id", address: "10.0.0.30", tokenSecret: "new" }));
    release();
    await run;
    expect(h.registry.setLearned).toHaveBeenCalledTimes(1);
    await expect(vi.mocked(h.registry.setLearned).mock.results[0].value).resolves.toBe(false);
    expect(h.hosts.get("gen-id")).toMatchObject({ address: "10.0.0.30" });
    expect(h.hosts.get("gen-id")).not.toHaveProperty("fallbacks");
  });

  it("hostAddress follows the active node", async () => {
    let primaryUp = true;
    const h = harness({
      request: (_m, p, _q, address) => {
        if (address === "10.0.0.20" && !primaryUp) down();
        if (p === "/nodes/pve1/network") return [];
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    h.hosts.set("gen-id", { ...h.hosts.get("gen-id")!, primaryNode: "pve1", fallbacks: [PVE2] });
    h.transports.invalidate("gen-id");
    const ips = async () => ((await h.call(IPC_STORAGE.netList, "gen-id", "pve1")) as { hostIps: string[] }).hostIps;
    expect(await ips()).toEqual(["10.0.0.20"]);
    primaryUp = false;
    await (await h.transports.get("gen-id")).request("GET", "/version");
    expect(await ips()).toEqual(["10.0.0.21"]);
  });

  it("hostsTest uses a plain transport on the entered address", async () => {
    const h = harness({
      request: (_m, _p, _q, address) => {
        if (address === "10.0.0.20") down();
        return { version: "8.2" };
      },
    });
    await h.call(IPC.hostsSave, draft());
    h.hosts.set("gen-id", { ...h.hosts.get("gen-id")!, primaryNode: "pve1", fallbacks: [PVE2] });
    const r = (await h.call(IPC.hostsTest, draft({ id: "gen-id", tokenSecret: "" }))) as { ok: boolean };
    expect(r.ok).toBe(false);
    expect(h.requests.every((q) => q.address === "10.0.0.20")).toBe(true);
  });
});
