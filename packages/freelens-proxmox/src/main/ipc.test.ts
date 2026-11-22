import { describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { createTransports, registerHandlers } from "./ipc";
import { PveError } from "./pve/client";

import type { HostConfig, HostDraft, TlsProbe } from "../common/types";
import type { IpcDeps } from "./ipc";
import type { PveTransport } from "./pve/client";

const SECRET = "s3cr3t-token-value";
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

function harness(opts: { probe?: TlsProbe | Error; request?: (m: string, p: string, q?: unknown) => unknown } = {}) {
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const hosts = new Map<string, HostConfig>();
  const secrets = new Map<string, string>();
  const requests: { m: string; p: string; q?: unknown; secret: string }[] = [];
  const created: { secret: string; fp?: string }[] = [];
  const watcher = { states: vi.fn(() => []), select: vi.fn(), refresh: vi.fn(async () => undefined) };
  const registry = {
    list: () => [...hosts.values()],
    get: (id: string) => hosts.get(id),
    save: async (h: HostConfig) => void hosts.set(h.id, h),
    delete: async (id: string) => void hosts.delete(id),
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
    const t: PveTransport = {
      openWebSocket: () => Promise.reject(new Error("not implemented")),
      async request<T>(m: string, p: string, q?: unknown) {
        requests.push({ m, p, q, secret: o.secret });
        return (opts.request ? opts.request(m, p, q) : { version: "8.2" }) as T;
      },
    };
    return t;
  };
  const deps: IpcDeps = {
    registry,
    secrets: secretStore,
    transports: createTransports(registry, secretStore, createTransport),
    watcher: watcher as unknown as IpcDeps["watcher"],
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
  return { call, hosts, secrets, requests, created, watcher };
}

const draft = (over: Partial<HostDraft> = {}): HostDraft => ({
  name: "PVE",
  address: "10.0.0.20",
  port: 8006,
  tokenId: "root@pam!freelens",
  tokenSecret: SECRET,
  ...over,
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
