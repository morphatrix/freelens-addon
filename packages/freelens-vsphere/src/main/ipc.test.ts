import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fixture } from "../../test/vim-server";
import { AUTH_STATE_UNREADABLE, CONSOLE_HOST_CHANGED, CONSOLE_PRIVILEGE, IPC } from "../common/types";
import { parseXml, xmlEscape } from "../common/xml";
import { AuthStateStore } from "./hosts/auth-state";
import { CONSOLE_BLOCKED, createSessions, registerHandlers } from "./ipc";
import { VimFault } from "./vim/soap";
import { HostWatcher } from "./watcher";

import type { ConnectionTest, HostConfig, HostDraft, HostState, Privileges, TlsProbe } from "../common/types";
import type { XmlNode } from "../common/xml";
import type { IpcDeps } from "./ipc";
import type { SoapTransport, SoapTransportOptions } from "./vim/soap";

const PW = `S3ntinel&<"pw'>!\\é-7`;
const PW2 = "Other-Pw-42";
const SESSION_KEY = "52aaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const COOKIE = "cookie-sentinel-1";
const FP = Array.from({ length: 32 }, () => "AB").join(":");
const FP2 = Array.from({ length: 32 }, () => "CD").join(":");
const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const CERT = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfYWJj\nZGVm\n-----END CERTIFICATE-----";

const fixtureBody = (name: string): XmlNode => {
  const env = parseXml(fixture(name));
  const resp = env.children.find((c) => c.name === "Body")?.children[0];
  if (!resp) throw new Error("reponse absente");
  return resp;
};
const xmlBody = (xml: string): XmlNode => parseXml(xml);

const tlsOk = (over: Partial<TlsProbe> = {}): TlsProbe => ({
  trusted: true,
  fingerprint: FP,
  subject: "CN=vc",
  issuer: "CN=ca",
  validTo: "x",
  ...over,
});

interface FakeServer {
  /** Accepted password; a Login with another one gets InvalidLogin. */
  password: string;
  bodies: string[];
  /** Bodies of the requests answered without a fault (after login). */
  answered: string[];
  transports: { opts: SoapTransportOptions; cleared: number }[];
  noPermission?: string;
  /** Logout never answers (a vCenter that hangs). */
  hangLogout?: boolean;
  /** Login fails with this error whatever the password (timeout, network...). */
  loginError?: Error;
  /** Unknown requests are rejected with an error that echoes the body (worst case of a leaky transport). */
}

/** SOAP transport double that behaves like a vCenter: a session cookie, InvalidLogin, NotAuthenticated. */
function fakeServer(password = PW): FakeServer & { create: (o: SoapTransportOptions) => SoapTransport } {
  const srv: FakeServer = { password, bodies: [], answered: [], transports: [] };
  const create = (opts: SoapTransportOptions): SoapTransport => {
    const rec = { opts, cleared: 0 };
    srv.transports.push(rec);
    let cookie: string | undefined;
    return {
      clearCookie() {
        rec.cleared++;
        cookie = undefined;
      },
      async call(body: string) {
        srv.bodies.push(body);
        const tag = /^<([A-Za-z_]+)/.exec(body)?.[1] ?? "";
        if (tag === "RetrieveServiceContent") return fixtureBody("RetrieveServiceContent.xml");
        if (tag === "Login") {
          if (srv.loginError) throw srv.loginError;
          const pw = parseXml(body).children.find((c) => c.name === "password")?.text;
          if (pw !== srv.password) throw new VimFault("InvalidLogin");
          cookie = COOKIE;
          return fixtureBody("Login.xml");
        }
        if (cookie !== COOKIE) throw new VimFault("NotAuthenticated");
        if (srv.noPermission) throw new VimFault("NoPermission", undefined, srv.noPermission);
        srv.answered.push(body);
        switch (tag) {
          case "Logout":
            if (srv.hangLogout) return new Promise<XmlNode>(() => undefined);
            cookie = undefined;
            return xmlBody("<LogoutResponse/>");
          case "CurrentTime":
            return fixtureBody("CurrentTime.xml");
          case "CreateContainerView":
            return fixtureBody("CreateContainerView.xml");
          case "RetrievePropertiesEx":
            if (body.includes("ContainerView")) return fixtureBody("RetrievePropertiesEx-inventory.xml");
            return fixtureBody("recentTask.xml");
          case "HasPrivilegeOnEntities":
            return fixtureBody("HasPrivilegeOnEntities.xml");
          case "PowerOnVM_Task":
          case "PowerOffVM_Task":
          case "SuspendVM_Task":
          case "ResetVM_Task":
          case "EnterMaintenanceMode_Task":
          case "ExitMaintenanceMode_Task":
            return xmlBody(`<${tag}Response><returnval type="Task">task-77</returnval></${tag}Response>`);
          case "ShutdownGuest":
          case "RebootGuest":
            return xmlBody(`<${tag}Response/>`);
          default:
            throw new Error(`requete inattendue ${body}`);
        }
      },
    };
  };
  return Object.assign(srv, { create });
}

interface HarnessOptions {
  probe?: TlsProbe | Error;
  password?: string;
  realWatcher?: boolean;
  /** Shared with an earlier harness: the same registry, secrets and auth-state file after a simulated restart. */
  hosts?: Map<string, HostConfig>;
  secrets?: Map<string, string>;
  authFile?: string;
}

function harness(opts: HarnessOptions = {}) {
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const hosts = opts.hosts ?? new Map<string, HostConfig>();
  /** When set, registry.save waits for it (the window between the secret write and the registry write). */
  const ctl: { saveGate?: Promise<void> } = {};
  const secrets = opts.secrets ?? new Map<string, string>();
  const authFile = opts.authFile ?? join(mkdtempSync(join(tmpdir(), "vs-ipc-auth-")), "auth-state.json");
  const auth = new AuthStateStore(authFile);
  const srv = fakeServer(opts.password ?? PW);
  const negotiated: { address: string; port: number }[] = [];
  const negotiate = vi.fn(async (address: string, port: number) => {
    negotiated.push({ address, port });
    return "8.0.3.0";
  });
  const vmca = vi.fn(async () => ["-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n", "ROOT2\n"]);
  const registry = {
    list: () => [...hosts.values()],
    get: (id: string) => hosts.get(id),
    save: async (h: HostConfig) => {
      if (ctl.saveGate) await ctl.saveGate;
      hosts.set(h.id, h);
    },
    delete: async (id: string) => void hosts.delete(id),
  } as unknown as IpcDeps["registry"];
  const secretStore = {
    getPassword: async (id: string) => {
      const s = secrets.get(id);
      if (s === undefined) throw new Error(`no password for host ${id}`);
      return s;
    },
    setPassword: async (id: string, s: string) => void secrets.set(id, s),
    delete: async (id: string) => void secrets.delete(id),
  } as unknown as IpcDeps["secrets"];
  const consoles = {
    start: vi.fn(async () => undefined),
    send: vi.fn(),
    stop: vi.fn(),
    stopHost: vi.fn(),
    stopVm: vi.fn(),
  };
  const calls: string[] = [];
  consoles.stopVm.mockImplementation(() => void calls.push("stopVm"));
  const consoleDetach = vi.fn(async (_host: HostConfig, _vm: unknown): Promise<void> => void calls.push("detach"));
  const closeConsoleWindows = vi.fn();
  const cancelTransfers = vi.fn();
  const endConsoles = (id: string, reason: string) => {
    consoles.stopHost(id, reason);
    closeConsoleWindows(id);
  };
  const consoleWindow = vi.fn(
    async (_host: HostConfig, _s: { call: (b: string) => Promise<unknown> }, _vm: unknown): Promise<void> => undefined,
  );
  const sessions = createSessions(registry, secretStore, {
    negotiate,
    createTransport: srv.create,
    auth,
    onBlocked: (id) => endConsoles(id, CONSOLE_BLOCKED),
  });
  const emitted: unknown[][] = [];
  const emit = (ch: string, ...a: unknown[]) => void emitted.push([ch, ...a]);
  const fakeWatcher = {
    states: vi.fn((): HostState[] => []),
    select: vi.fn(),
    refresh: vi.fn(async () => undefined),
    unblock: vi.fn(),
    invalidate: vi.fn(),
  };
  const watcher = opts.realWatcher
    ? new HostWatcher({ hosts: () => registry.list(), session: sessions.get, emit })
    : fakeWatcher;
  const index = {
    query: vi.fn((_q: string, _l: number, hosts: { hostId: string }[]) => ({
      hits: [],
      total: 0,
      hosts: hosts.map((h) => ({ hostId: h.hostId, indexedAt: null, stale: false })),
    })),
  };
  let now = 1_000_000;
  const ids = [ID1, ID2];
  const deps: IpcDeps = {
    registry,
    secrets: secretStore,
    sessions,
    watcher,
    index: { query: index.query } as unknown as IpcDeps["index"],
    probeTls: async () => {
      const p = opts.probe ?? tlsOk();
      if (p instanceof Error) throw p;
      return p;
    },
    negotiate,
    createTransport: srv.create,
    fetchVmcaRoots: vmca,
    newId: () => ids.shift() ?? "33333333-3333-4333-8333-333333333333",
    now: () => now,
    consoles,
    consoleWindow,
    consoleDetach,
    closeConsoleWindows,
    cancelTransfers,
  };
  registerHandlers({ handle: (ch, fn) => void handlers.set(ch, fn) }, deps);
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!(undefined, ...a);
  const callFrom = (sender: unknown, ch: string, ...a: unknown[]) => handlers.get(ch)!({ sender }, ...a);
  const logins = () => srv.bodies.filter((b) => b.startsWith("<Login>")).length;
  const count = (tag: string) => srv.answered.filter((b) => b.startsWith(`<${tag}>`)).length;
  return {
    auth,
    authFile,
    ctl,
    call,
    callFrom,
    consoles,
    consoleWindow,
    consoleDetach,
    calls,
    closeConsoleWindows,
    cancelTransfers,
    hosts,
    secrets,
    srv,
    sessions,
    negotiate,
    vmca,
    watcher: fakeWatcher,
    realWatcher: watcher,
    index,
    emitted,
    logins,
    count,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const draft = (over: Partial<HostDraft> = {}): HostDraft => ({
  name: "VC",
  address: "vc.corp.lan",
  port: 443,
  username: "adm@corp.lan",
  password: PW,
  ...over,
});

async function withHost(over: Partial<HostDraft> = {}, hopts: Parameters<typeof harness>[0] = {}) {
  const h = harness(hopts);
  const saved = (await h.call(IPC.hostsSave, draft(over))) as HostConfig;
  return { h, saved };
}

describe("vmSearch", () => {
  it("returns an empty result for a non-string query", async () => {
    const h = harness();
    h.watcher.states.mockReturnValue([{ hostId: "h1", status: "up" }]);
    const r = await h.call(IPC.vmSearch, 42);
    expect(r).toEqual({ hits: [], total: 0, hosts: [{ hostId: "h1", indexedAt: null, stale: false }] });
    expect(h.index.query).toHaveBeenCalledWith("", 50, [{ hostId: "h1", status: "up" }]);
  });

  it("clamps the limit between 1 and 200, default 50", async () => {
    const h = harness();
    await h.call(IPC.vmSearch, "web", 1000);
    await h.call(IPC.vmSearch, "web", 0);
    await h.call(IPC.vmSearch, "web", 2.5);
    await h.call(IPC.vmSearch, "web");
    expect(h.index.query.mock.calls.map((c) => c[1])).toEqual([200, 1, 50, 50]);
  });
});

describe("hostsSave", () => {
  it("generates a UUID id, stores the password apart and returns no password", async () => {
    const { h, saved } = await withHost();
    expect(saved).toEqual({ id: ID1, name: "VC", address: "vc.corp.lan", port: 443, username: "adm@corp.lan" });
    expect(h.secrets.get(ID1)).toBe(PW);
    expect(JSON.stringify([...h.hosts.values()])).not.toContain("S3ntinel");
    expect(h.watcher.refresh).toHaveBeenCalled();
  });

  it("normalises the fingerprint and keeps a PEM extraCa", async () => {
    const { saved } = await withHost({ tlsFingerprint: FP.toLowerCase().replaceAll(":", ""), extraCa: CERT });
    expect(saved.tlsFingerprint).toBe(FP);
    expect(saved.extraCa).toBe(CERT);
  });

  it("requires a password for a new host", async () => {
    const h = harness();
    await expect(h.call(IPC.hostsSave, draft({ password: undefined }))).rejects.toThrow("mot de passe requis");
    expect(h.hosts.size).toBe(0);
  });

  it.each([
    ["empty name", { name: " " }, "nom"],
    ["long name", { name: "x".repeat(101) }, "nom"],
    ["address", { address: "vc corp" }, "adresse"],
    ["port", { port: 0 }, "port"],
    ["username", { username: "adm" }, "utilisateur"],
    ["fingerprint", { tlsFingerprint: "AB:CD" }, "empreinte"],
    ["private key", { extraCa: `${CERT}\n-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----` }, "cle privee"],
    ["not pem", { extraCa: "hello" }, "autorite"],
    ["pem with garbage", { extraCa: `${CERT}\ngarbage` }, "autorite"],
    ["huge pem", { extraCa: `${CERT}\n`.repeat(2000) }, "autorite"],
    ["long password", { password: "p".repeat(1025) }, "mot de passe"],
    ["password with a control character", { password: `${PW}\u0001` }, "mot de passe"],
    ["unknown id", { id: ID2 }, "hote inconnu"],
    ["non uuid id", { id: "../x" }, "hote inconnu"],
  ])("rejects an invalid %s before anything, with no password in the error", async (_n, over, msg) => {
    const h = harness();
    const err = await (h.call(IPC.hostsSave, draft(over as Partial<HostDraft>)) as Promise<unknown>).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(msg);
    expect((err as Error).message).not.toContain("S3ntinel");
    expect(h.hosts.size).toBe(0);
    expect(h.secrets.size).toBe(0);
  });

  it("asks the password again when address, port or username change", async () => {
    const { h } = await withHost();
    for (const over of [{ address: "other.corp.lan" }, { port: 8443 }, { username: "x@corp.lan" }]) {
      await expect(h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, ...over }))).rejects.toThrow(
        "mot de passe requis",
      );
    }
    expect(h.hosts.get(ID1)?.address).toBe("vc.corp.lan");
  });

  it("keeps the session when only the name changes", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await h.call(IPC.hostsSave, draft({ id: ID1, name: "VC2", password: undefined }));
    expect(await h.sessions.get(ID1)).toBe(s1);
    expect(h.watcher.unblock).not.toHaveBeenCalled();
  });

  it("re-entering the same password keeps the session (and its block)", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await h.call(IPC.hostsSave, draft({ id: ID1 }));
    expect(await h.sessions.get(ID1)).toBe(s1);
  });

  it("a new password logs the old session out, drops it and unblocks the host", async () => {
    const { h } = await withHost({}, { password: PW2 });
    const s1 = await h.sessions.get(ID1);
    await expect(s1.login()).rejects.toThrow("identifiants refuses");
    expect(s1.authRefused).toBe(true);
    await h.call(IPC.hostsSave, draft({ id: ID1, password: PW2 }));
    expect(h.secrets.get(ID1)).toBe(PW2);
    const s2 = await h.sessions.get(ID1);
    expect(s2).not.toBe(s1);
    expect(s2.loginBlocked).toBe(false);
    expect(h.watcher.unblock).toHaveBeenCalledWith(ID1);
    await s2.login();
    expect(h.logins()).toBe(2);
  });

  it("a dropped session still held by a poll can never log in again", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await s1.login();
    await h.call(IPC.hostsSave, draft({ id: ID1, username: "other@corp.lan", password: PW2 }));
    const before = h.logins();
    await expect(s1.call("<CurrentTime/>")).rejects.toThrow("session fermee");
    expect(h.logins()).toBe(before);
  });

  it("no Login mixes the old account or target with the new password while the save is written", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await s1.login();
    let finish!: () => void;
    h.ctl.saveGate = new Promise<void>((r) => {
      finish = r;
    });
    const pending = h.call(
      IPC.hostsSave,
      draft({ id: ID1, address: "vc2.corp.lan", username: "other@corp.lan", password: PW2 }),
    ) as Promise<HostConfig>;
    await Promise.resolve();
    // the new password is already stored, the registry still holds the old account and target
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const before = h.logins();
    await expect(s1.login()).rejects.toThrow("session fermee");
    let built = false;
    const next = h.sessions.get(ID1).then((s) => {
      built = true;
      return s;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(built).toBe(false);
    expect(h.logins()).toBe(before);
    finish();
    await pending;
    const s2 = await next;
    h.srv.password = PW2;
    await s2.login();
    const loginBodies = h.srv.bodies.filter((b) => b.startsWith("<Login>"));
    expect(loginBodies.at(-1)).toContain("<userName>other@corp.lan</userName>");
    expect(h.srv.transports.at(-1)?.opts.address).toBe("vc2.corp.lan");
    for (const b of loginBodies) {
      if (b.includes("<userName>adm@corp.lan</userName>")) expect(b).not.toContain(PW2);
    }
  });

  it("drops the old session and invalidates the watcher before writing, without waiting for the Logout", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await s1.login();
    h.srv.hangLogout = true;
    let invalidatedBeforeWrite = false;
    const save = h.hosts.set.bind(h.hosts);
    h.hosts.set = (id: string, v: HostConfig) => {
      invalidatedBeforeWrite = h.watcher.invalidate.mock.calls.some((c) => c[0] === ID1);
      return save(id, v);
    };
    await h.call(IPC.hostsSave, draft({ id: ID1, password: PW2 }));
    expect(invalidatedBeforeWrite).toBe(true);
    expect(h.srv.bodies.some((b) => b.startsWith("<Logout>"))).toBe(true);
    expect(h.watcher.unblock).toHaveBeenCalledWith(ID1);
  });

  it("a new fingerprint or extraCa drops the session", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, tlsFingerprint: FP }));
    const s2 = await h.sessions.get(ID1);
    expect(s2).not.toBe(s1);
    expect(h.srv.transports.at(-1)?.opts.tlsFingerprint).toBe(FP);
    await h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, tlsFingerprint: FP, extraCa: CERT }));
    expect(await h.sessions.get(ID1)).not.toBe(s2);
    expect(h.srv.transports.at(-1)?.opts.extraCa).toBe(CERT);
  });

  it("restores the previous password when saving an existing host fails", async () => {
    const { h } = await withHost();
    h.hosts.set = () => {
      throw new Error("disk full");
    };
    await expect(h.call(IPC.hostsSave, draft({ id: ID1, password: PW2 }))).rejects.toThrow("disk full");
    expect(h.secrets.get(ID1)).toBe(PW);
  });

  it("deletes the password of a new host whose save fails", async () => {
    const h = harness();
    h.hosts.set = () => {
      throw new Error("disk full");
    };
    await expect(h.call(IPC.hostsSave, draft())).rejects.toThrow("disk full");
    expect(h.secrets.size).toBe(0);
  });
});

describe("hostsDelete", () => {
  it("logs out, forgets the session and the password", async () => {
    const { h } = await withHost();
    const s1 = await h.sessions.get(ID1);
    await s1.login();
    await h.call(IPC.hostsDelete, ID1);
    expect(h.count("Logout")).toBe(1);
    expect(h.secrets.has(ID1)).toBe(false);
    expect(h.hosts.has(ID1)).toBe(false);
    await expect(h.sessions.get(ID1)).rejects.toThrow("hote inconnu");
  });

  it("rejects an unknown id", async () => {
    const h = harness();
    await expect(h.call(IPC.hostsDelete, "nope")).rejects.toThrow("hote inconnu");
  });
});

describe("hostsTest", () => {
  it("an untrusted certificate without fingerprint nor extraCa returns the probe and sends no Login", async () => {
    const h = harness({ probe: tlsOk({ trusted: false }) });
    const r = (await h.call(IPC.hostsTest, draft())) as ConnectionTest;
    expect(r.ok).toBe(false);
    expect(r.tls?.trusted).toBe(false);
    expect(h.logins()).toBe(0);
    expect(h.negotiate).not.toHaveBeenCalled();
    expect(h.srv.bodies).toEqual([]);
  });

  it("a pinned fingerprint that differs sends no Login", async () => {
    const h = harness({ probe: tlsOk({ trusted: false, fingerprint: FP2 }) });
    const r = (await h.call(IPC.hostsTest, draft({ tlsFingerprint: FP }))) as ConnectionTest;
    expect(r.ok).toBe(false);
    expect(r.error).toContain("empreinte");
    expect(h.logins()).toBe(0);
  });

  it("a matching pinned fingerprint logs in, reads about and logs out", async () => {
    const h = harness({ probe: tlsOk({ trusted: false, fingerprint: FP }) });
    const r = (await h.call(IPC.hostsTest, draft({ tlsFingerprint: FP }))) as ConnectionTest;
    expect(r).toMatchObject({ ok: true, version: "8.0.3", build: "24322831", apiVersion: "8.0.3.0" });
    expect(h.logins()).toBe(1);
    expect(h.count("Logout")).toBe(1);
    expect(h.srv.transports[0]?.opts.tlsFingerprint).toBe(FP);
  });

  it("InvalidLogin gives authRefused, with one Login only", async () => {
    const h = harness({ password: PW2 });
    const r = (await h.call(IPC.hostsTest, draft())) as ConnectionTest;
    expect(r).toMatchObject({ ok: false, authRefused: true, error: "identifiants refuses" });
    expect(h.logins()).toBe(1);
  });

  it("uses a throwaway session, then unblocks the cached one when the stored credentials work", async () => {
    const { h } = await withHost();
    const cached = await h.sessions.get(ID1);
    cached.authRefused = true;
    cached.loginBlocked = true;
    const r = (await h.call(IPC.hostsTest, draft({ id: ID1, password: undefined }))) as ConnectionTest;
    expect(r.ok).toBe(true);
    expect(cached.sessionKey()).toBe("");
    expect(cached.loginBlocked).toBe(false);
    expect(h.watcher.unblock).toHaveBeenCalledWith(ID1);
  });

  it("a test with another password than the stored one does not unblock the cached session", async () => {
    const { h } = await withHost({}, { password: PW2 });
    const cached = await h.sessions.get(ID1);
    cached.authRefused = true;
    cached.loginBlocked = true;
    const r = (await h.call(IPC.hostsTest, draft({ id: ID1, password: PW2 }))) as ConnectionTest;
    expect(r.ok).toBe(true);
    expect(cached.loginBlocked).toBe(true);
    expect(h.watcher.unblock).not.toHaveBeenCalled();
  });

  it("does not send the stored password to another address", async () => {
    const { h } = await withHost();
    const r = (await h.call(
      IPC.hostsTest,
      draft({ id: ID1, password: undefined, address: "evil.corp.lan" }),
    )) as ConnectionTest;
    expect(r.ok).toBe(false);
    expect(r.error).toContain("mot de passe requis");
    expect(h.logins()).toBe(0);
  });
});

describe("hostsTrustVmca", () => {
  it("returns the roots as one PEM string", async () => {
    const h = harness();
    const pem = await h.call(IPC.hostsTrustVmca, draft(), FP.toLowerCase());
    expect(pem).toBe("-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n\nROOT2\n");
    expect(h.vmca).toHaveBeenCalledWith("vc.corp.lan", 443, FP);
  });

  it("rejects an invalid leaf fingerprint", async () => {
    const h = harness();
    await expect(h.call(IPC.hostsTrustVmca, draft(), "zz")).rejects.toThrow("empreinte");
    expect(h.vmca).not.toHaveBeenCalled();
  });
});

describe("hostsUnblock", () => {
  it("resets the session, clears the privilege cache and polls again", async () => {
    const { h } = await withHost();
    const s = await h.sessions.get(ID1);
    s.authRefused = true;
    s.loginBlocked = true;
    await h.call(IPC.hostsUnblock, ID1);
    expect(s.loginBlocked).toBe(false);
    expect(s.authRefused).toBe(false);
    expect(h.watcher.unblock).toHaveBeenCalledWith(ID1);
  });

  it("rejects an unknown host", async () => {
    const h = harness();
    await expect(h.call(IPC.hostsUnblock, ID2)).rejects.toThrow("hote inconnu");
  });
});

describe("watch", () => {
  it("select and refresh reach the watcher", async () => {
    const h = harness();
    await h.call(IPC.watchSelect, ID1);
    await h.call(IPC.watchSelect, null);
    await h.call(IPC.watchRefresh);
    expect(h.watcher.select).toHaveBeenNthCalledWith(1, ID1);
    expect(h.watcher.select).toHaveBeenNthCalledWith(2, undefined);
    expect(h.watcher.refresh).toHaveBeenCalled();
  });
});

describe("vmAction and hostAction", () => {
  it.each([
    ["../x", "powerOn"],
    ["host-9", "powerOn"],
    ["vm-14", "destroy"],
    ["vm-14<a>", "powerOn"],
  ])("vmAction refuses %s %s with no request", async (vm, action) => {
    const { h } = await withHost();
    await expect(h.call(IPC.vmAction, ID1, vm, action)).rejects.toThrow(/invalide/);
    expect(h.srv.bodies).toEqual([]);
  });

  it("hostAction refuses a VM and an unknown action", async () => {
    const { h } = await withHost();
    await expect(h.call(IPC.hostAction, ID1, "vm-14", "enterMaintenance")).rejects.toThrow("invalide");
    await expect(h.call(IPC.hostAction, ID1, "host-9", "powerOn")).rejects.toThrow("invalide");
    expect(h.srv.bodies).toEqual([]);
  });

  it("powerOn returns the task key and refreshes", async () => {
    const { h } = await withHost();
    h.watcher.refresh.mockClear();
    const key = await h.call(IPC.vmAction, ID1, "vm-14", "powerOn");
    expect(key).toBe("task-77");
    expect(h.srv.bodies.at(-1)).toBe(`<PowerOnVM_Task><_this type="VirtualMachine">vm-14</_this></PowerOnVM_Task>`);
    expect(h.watcher.refresh).toHaveBeenCalled();
  });

  it.each([
    ["powerOff", "PowerOffVM_Task", "task-77"],
    ["suspend", "SuspendVM_Task", "task-77"],
    ["reset", "ResetVM_Task", "task-77"],
    ["shutdownGuest", "ShutdownGuest", null],
    ["rebootGuest", "RebootGuest", null],
  ])("%s calls %s", async (action, method, expected) => {
    const { h } = await withHost();
    expect(await h.call(IPC.vmAction, ID1, "vm-14", action)).toBe(expected);
    expect(h.srv.bodies.at(-1)).toBe(`<${method}><_this type="VirtualMachine">vm-14</_this></${method}>`);
  });

  it("enterMaintenance and exitMaintenance send their exact bodies", async () => {
    const { h } = await withHost();
    expect(await h.call(IPC.hostAction, ID1, "host-9", "enterMaintenance")).toBe("task-77");
    expect(h.srv.bodies.at(-1)).toBe(
      `<EnterMaintenanceMode_Task><_this type="HostSystem">host-9</_this><timeout>0</timeout>` +
        `<evacuatePoweredOffVms>false</evacuatePoweredOffVms></EnterMaintenanceMode_Task>`,
    );
    expect(await h.call(IPC.hostAction, ID1, "host-9", "exitMaintenance")).toBe("task-77");
    expect(h.srv.bodies.at(-1)).toBe(
      `<ExitMaintenanceMode_Task><_this type="HostSystem">host-9</_this><timeout>0</timeout></ExitMaintenanceMode_Task>`,
    );
  });

  it("NoPermission propagates with the missing privilege", async () => {
    const { h } = await withHost();
    h.srv.noPermission = "VirtualMachine.Interact.PowerOn";
    await expect(h.call(IPC.vmAction, ID1, "vm-14", "powerOn")).rejects.toThrow(
      "droit manquant VirtualMachine.Interact.PowerOn",
    );
  });

  it("an action on a blocked host sends nothing", async () => {
    const { h } = await withHost({}, { password: PW2 });
    await expect(h.call(IPC.vmAction, ID1, "vm-14", "powerOn")).rejects.toThrow("identifiants refuses");
    const n = h.srv.bodies.length;
    await expect(h.call(IPC.vmAction, ID1, "vm-14", "powerOn")).rejects.toThrow("identifiants refuses");
    expect(h.srv.bodies.length).toBe(n);
    expect(h.logins()).toBe(1);
  });
});

describe("privileges", () => {
  it("asks every distinct action privilege once, for valid ids only, and serves the cache after", async () => {
    const { h } = await withHost();
    await (await h.sessions.get(ID1)).login();
    const p = (await h.call(IPC.privileges, ID1, ["vm-14", "host-9", "../x", "vm-14", 3])) as Privileges;
    expect(p["vm-14"]?.["VirtualMachine.Interact.PowerOn"]).toBe(true);
    expect(Object.keys(p).sort()).toEqual(["host-9", "vm-14"]);
    const body = h.srv.bodies.find((b) => b.startsWith("<HasPrivilegeOnEntities>")) ?? "";
    expect(body.match(/<privId>/g)).toHaveLength(35);
    expect(body).toContain(`<privId>${CONSOLE_PRIVILEGE}</privId>`);
    expect(body.match(/<entity /g)).toHaveLength(2);
    expect(body).not.toContain("../x");
    const again = await h.call(IPC.privileges, ID1, ["vm-14", "host-9"]);
    expect(again).toEqual(p);
    expect(h.count("HasPrivilegeOnEntities")).toBe(1);
  });

  it("fetches only uncached ids, and everything again after 5 min", async () => {
    const { h } = await withHost();
    await (await h.sessions.get(ID1)).login();
    await h.call(IPC.privileges, ID1, ["vm-14"]);
    await h.call(IPC.privileges, ID1, ["vm-14", "host-9"]);
    const second = h.srv.answered.filter((b) => b.startsWith("<HasPrivilegeOnEntities>"))[1] ?? "";
    expect(second.match(/<entity /g)).toHaveLength(1);
    expect(second).toContain("host-9");
    h.advance(5 * 60_000 + 1);
    await h.call(IPC.privileges, ID1, ["vm-14", "host-9"]);
    expect(h.count("HasPrivilegeOnEntities")).toBe(3);
  });

  it("unblock and a dropped session clear the cache", async () => {
    const { h } = await withHost();
    await (await h.sessions.get(ID1)).login();
    await h.call(IPC.privileges, ID1, ["vm-14"]);
    await h.call(IPC.hostsUnblock, ID1);
    await h.call(IPC.privileges, ID1, ["vm-14"]);
    expect(h.count("HasPrivilegeOnEntities")).toBe(2);
    await h.call(IPC.hostsSave, draft({ id: ID1, password: PW2 }));
    h.srv.password = PW2;
    await (await h.sessions.get(ID1)).login();
    await h.call(IPC.privileges, ID1, ["vm-14"]);
    expect(h.count("HasPrivilegeOnEntities")).toBe(3);
  });

  it("on a session not yet logged in, the request is sent again with the real session key", async () => {
    const { h } = await withHost();
    await h.call(IPC.privileges, ID1, ["vm-14"]);
    const sent = h.srv.answered.filter((b) => b.startsWith("<HasPrivilegeOnEntities>"));
    expect(sent.at(-1)).toContain(`<sessionId>${SESSION_KEY}</sessionId>`);
  });

  it("no valid id: no request", async () => {
    const { h } = await withHost();
    expect(await h.call(IPC.privileges, ID1, ["../x"])).toEqual({});
    await expect(h.call(IPC.privileges, ID1, "vm-14")).rejects.toThrow("invalide");
    expect(h.srv.bodies).toEqual([]);
  });
});

describe("taskInfo and events", () => {
  it("validate their references before any request", async () => {
    const { h } = await withHost();
    await expect(h.call(IPC.taskInfo, ID1, "task-1<")).rejects.toThrow("invalide");
    await expect(h.call(IPC.events, ID1, "../x")).rejects.toThrow("invalide");
    await expect(h.call(IPC.taskInfo, "nope", "task-1")).rejects.toThrow("hote inconnu");
    expect(h.srv.bodies).toEqual([]);
  });
});

describe("secrecy", () => {
  it("no return value, emitted payload or rejection carries the password, the cookie or the session key", async () => {
    const h = harness({ realWatcher: true, probe: tlsOk() });
    const outputs: unknown[] = [];
    const run = async (ch: string, ...a: unknown[]) => {
      try {
        outputs.push(await h.call(ch, ...a));
      } catch (e) {
        outputs.push((e as Error).message, (e as Error).stack);
      }
    };
    const w = h.realWatcher as HostWatcher;
    w.start();
    await run(IPC.hostsSave, draft());
    await run(IPC.hostsTest, draft({ id: ID1, password: undefined }));
    await run(IPC.hostsTest, draft({ password: `${PW}x` }));
    await run(IPC.hostsList);
    await run(IPC.watchSelect, ID1);
    await w.refresh();
    await run(IPC.hostsStates);
    await run(IPC.privileges, ID1, ["vm-14"]);
    await run(IPC.vmAction, ID1, "vm-14", "powerOn");
    await run(IPC.vmAction, ID1, "vm-14", "shutdownGuest");
    await run(IPC.taskInfo, ID1, "task-1");
    await run(IPC.events, ID1, null);
    await run(IPC.hostsSave, draft({ id: ID1, password: `${PW}-wrong` }));
    await run(IPC.vmAction, ID1, "vm-14", "powerOn");
    await w.refresh();
    await run(IPC.hostsStates);
    await run(IPC.hostsSave, draft({ name: "", password: PW }));
    await run(IPC.hostsDelete, ID1);
    w.stop();
    const all = JSON.stringify([outputs, h.emitted]);
    expect(h.logins()).toBeGreaterThan(1);
    expect(all).toContain("identifiants refuses");
    for (const secret of [PW, xmlEscape(PW), "S3ntinel", SESSION_KEY, COOKIE]) expect(all).not.toContain(secret);
  });
});

const settle = () => new Promise((r) => setTimeout(r, 30));

/** A host saved with PW on a vCenter that accepts only PW2: its first Login is refused and the block persisted. */
async function refusedHost(hopts: HarnessOptions = {}) {
  const { h } = await withHost({}, { password: PW2, ...hopts });
  await expect((await h.sessions.get(ID1)).login()).rejects.toThrow("identifiants refuses");
  await settle();
  expect(h.auth.get(ID1)).toEqual({ refused: true, message: "identifiants refuses" });
  return h;
}

/** Same registry, secrets and auth-state file, new store, new sessions, new watcher: a Freelens restart. */
async function restart(h: ReturnType<typeof harness>, hopts: HarnessOptions = {}) {
  const h2 = harness({ password: PW2, hosts: h.hosts, secrets: h.secrets, authFile: h.authFile, ...hopts });
  await h2.auth.load([...h.hosts.keys()]);
  return h2;
}

describe("auth block persisted across restarts", () => {
  it("a host refused before a restart sends zero Login after it, and the watcher shows auth", async () => {
    const h = await refusedHost();
    const h2 = await restart(h, { realWatcher: true });
    const w = h2.realWatcher as HostWatcher;
    w.start();
    await w.refresh();
    w.select(ID1);
    await w.refresh();
    await expect(h2.call(IPC.vmAction, ID1, "vm-14", "powerOn")).rejects.toThrow("identifiants refuses");
    await expect(h2.call(IPC.events, ID1, null)).rejects.toThrow("identifiants refuses");
    w.stop();
    expect(h2.logins()).toBe(0);
    expect(w.states()).toEqual([{ hostId: ID1, status: "auth", error: "identifiants refuses" }]);
  });

  it("a login that failed for another reason is persisted too, with its message", async () => {
    const { h } = await withHost();
    h.srv.loginError = new Error("timeout apres 60000 ms");
    await expect((await h.sessions.get(ID1)).login()).rejects.toThrow("timeout");
    await settle();
    expect(h.auth.get(ID1)).toEqual({ refused: false, message: "timeout apres 60000 ms" });
    const h2 = await restart(h, { realWatcher: true, password: PW });
    const w = h2.realWatcher as HostWatcher;
    w.start();
    await w.refresh();
    w.stop();
    expect(h2.logins()).toBe(0);
    expect(w.states()[0]).toMatchObject({ status: "auth", error: expect.stringContaining("timeout apres 60000 ms") });
  });

  it("a session refused right after its login is persisted", async () => {
    const { h } = await withHost();
    const s = await h.sessions.get(ID1);
    await s.login();
    // the cookie never holds (a proxy strips it): every request but Login and Logout is NotAuthenticated
    const t = (s as unknown as { t: SoapTransport }).t;
    const call = t.call.bind(t);
    t.call = async (body: string) => {
      if (!body.startsWith("<Login>") && !body.startsWith("<Logout>")) throw new VimFault("NotAuthenticated");
      return call(body);
    };
    await expect(s.call("<CurrentTime/>")).rejects.toThrow("session refusee apres login");
    await settle();
    expect(h.auth.get(ID1)).toEqual({ refused: false, message: "session refusee apres login" });
  });

  it("hostsUnblock clears the flag", async () => {
    const h = await refusedHost();
    const h2 = await restart(h);
    await h2.call(IPC.hostsUnblock, ID1);
    expect(h2.auth.get(ID1)).toBeUndefined();
    const h3 = await restart(h2);
    h3.srv.password = PW;
    await (await h3.sessions.get(ID1)).login();
    expect(h3.logins()).toBe(1);
  });

  it("hostsUnblock on a host whose session is not built yet lets it log in once", async () => {
    const h = await refusedHost();
    const h2 = await restart(h);
    await h2.call(IPC.hostsUnblock, ID1);
    await expect((await h2.sessions.get(ID1)).login()).rejects.toThrow("identifiants refuses");
    expect(h2.logins()).toBe(1);
  });

  it("hostsSave with a new password clears the flag", async () => {
    const h = await refusedHost();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: PW2 }));
    expect(h.auth.get(ID1)).toBeUndefined();
    expect(h.watcher.unblock).toHaveBeenCalledWith(ID1);
    await (await h.sessions.get(ID1)).login();
  });

  it("hostsSave with a new target clears the flag", async () => {
    const h = await refusedHost();
    await h.call(IPC.hostsSave, draft({ id: ID1, address: "vc2.corp.lan", password: PW }));
    expect(h.auth.get(ID1)).toBeUndefined();
  });

  it("hostsSave with the same password keeps the flag", async () => {
    const h = await refusedHost();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: PW }));
    expect(h.auth.get(ID1)).toBeDefined();
  });

  it("a successful hostsTest with the stored password clears the flag", async () => {
    const h = await refusedHost();
    h.srv.password = PW;
    const h2 = await restart(h, { password: PW });
    const r = (await h2.call(IPC.hostsTest, draft({ id: ID1, password: undefined }))) as ConnectionTest;
    expect(r.ok).toBe(true);
    expect(h2.auth.get(ID1)).toBeUndefined();
  });

  it("a failed hostsTest keeps the flag", async () => {
    const h = await refusedHost();
    const r = (await h.call(IPC.hostsTest, draft({ id: ID1, password: undefined }))) as ConnectionTest;
    expect(r.ok).toBe(false);
    expect(h.auth.get(ID1)).toBeDefined();
  });

  it("hostsDelete clears the flag", async () => {
    const h = await refusedHost();
    await h.call(IPC.hostsDelete, ID1);
    expect(h.auth.get(ID1)).toBeUndefined();
    const again = new AuthStateStore(h.authFile);
    await again.load([]);
    expect(again.get(ID1)).toBeUndefined();
  });
});

describe("unreadable auth state fails safe", () => {
  /** Two hosts saved with the good password, never blocked; then the auth-state file is overwritten. */
  async function twoHosts(content: string) {
    const { h } = await withHost({}, { password: PW });
    await h.call(IPC.hostsSave, draft({ id: undefined, name: "vc-b" }));
    expect([...h.hosts.keys()].sort()).toEqual([ID1, ID2].sort());
    writeFileSync(h.authFile, content);
    return h;
  }

  it("corrupt JSON: every registry host is blocked after a restart, zero Login, file renamed", async () => {
    const h = await twoHosts("{nope");
    const h2 = await restart(h, { realWatcher: true, password: PW });
    const w = h2.realWatcher as HostWatcher;
    w.start();
    await w.refresh();
    w.select(ID1);
    await w.refresh();
    await expect(h2.call(IPC.events, ID2, null)).rejects.toThrow(AUTH_STATE_UNREADABLE);
    w.stop();
    expect(h2.logins()).toBe(0);
    for (const st of w.states()) {
      expect(st).toMatchObject({ status: "auth", error: expect.stringContaining(AUTH_STATE_UNREADABLE) });
    }
    expect(w.states()).toHaveLength(2);
    expect(readFileSync(`${h.authFile}.corrupt`, "utf8")).toBe("{nope");
    const h3 = await restart(h2, { password: PW });
    await expect((await h3.sessions.get(ID1)).login()).rejects.toThrow(AUTH_STATE_UNREADABLE);
    expect(h3.logins()).toBe(0);
  });

  it("an entry with a valid host id but an invalid shape blocks that host only", async () => {
    const h = await twoHosts(JSON.stringify({ [ID1]: { refused: "yes" } }));
    const h2 = await restart(h, { password: PW });
    await expect((await h2.sessions.get(ID1)).login()).rejects.toThrow(AUTH_STATE_UNREADABLE);
    expect(h2.logins()).toBe(0);
    await (await h2.sessions.get(ID2)).login();
    expect(h2.logins()).toBe(1);
    expect(existsSync(`${h.authFile}.corrupt`)).toBe(false);
  });
});

describe("block of a dropped session", () => {
  /** A Login that hangs until settled by the test. */
  async function pendingLogin(h: ReturnType<typeof harness>) {
    const s = await h.sessions.get(ID1);
    const t = (s as unknown as { t: SoapTransport }).t;
    const call = t.call.bind(t);
    let fail!: (e: unknown) => void;
    t.call = async (body: string, o?: unknown) => {
      if (body.startsWith("<Login>")) {
        h.srv.bodies.push(body);
        return new Promise<XmlNode>((_, reject) => {
          fail = reject;
        });
      }
      return (call as (b: string, o?: unknown) => Promise<XmlNode>)(body, o);
    };
    const login = s.login();
    login.catch(() => undefined);
    await settle();
    return { login, fail: (e: unknown) => fail(e) };
  }

  it("a timeout received after dropAll is not persisted", async () => {
    const { h } = await withHost();
    const { login, fail } = await pendingLogin(h);
    await h.sessions.dropAll();
    fail(new Error("timeout apres 60000 ms"));
    await expect(login).rejects.toThrow("timeout");
    await settle();
    expect(h.auth.get(ID1)).toBeUndefined();
  });

  it("an InvalidLogin received after dropAll is still persisted", async () => {
    const { h } = await withHost();
    const { login, fail } = await pendingLogin(h);
    await h.sessions.dropAll();
    fail(new VimFault("InvalidLogin"));
    await expect(login).rejects.toThrow("identifiants refuses");
    await settle();
    expect(h.auth.get(ID1)).toEqual({ refused: true, message: "identifiants refuses" });
  });
});

describe("TLS trust change on a blocked host", () => {
  it("a new fingerprint or extraCa neither unblocks the host nor sends a Login", async () => {
    const h = await refusedHost({ realWatcher: true });
    const w = h.realWatcher as HostWatcher;
    w.start();
    await w.refresh();
    expect(w.states()[0]?.status).toBe("auth");
    const before = h.logins();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, tlsFingerprint: FP }));
    await w.refresh();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, tlsFingerprint: FP, extraCa: CERT }));
    await w.refresh();
    w.select(ID1);
    await w.refresh();
    w.stop();
    expect(h.logins()).toBe(before);
    expect(h.auth.get(ID1)).toEqual({ refused: true, message: "identifiants refuses" });
    expect(w.states()).toEqual([{ hostId: ID1, status: "auth", error: "identifiants refuses" }]);
    expect(h.srv.transports.at(-1)?.opts.extraCa).toBe(CERT);
  });

  it("the fake watcher is not unblocked by a trust-only change", async () => {
    const h = await refusedHost();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, tlsFingerprint: FP }));
    expect(h.watcher.unblock).not.toHaveBeenCalled();
    expect(h.watcher.invalidate).toHaveBeenCalledWith(ID1);
    await expect((await h.sessions.get(ID1)).login()).rejects.toThrow("identifiants refuses");
    expect(h.logins()).toBe(1);
  });
});

describe("hostsDelete without waiting", () => {
  it("resolves while the Logout hangs, and invalidates the watcher before deleting", async () => {
    const { h } = await withHost();
    await (await h.sessions.get(ID1)).login();
    h.srv.hangLogout = true;
    let invalidatedBefore = false;
    const del = h.hosts.delete.bind(h.hosts);
    h.hosts.delete = (id: string) => {
      invalidatedBefore = h.watcher.invalidate.mock.calls.some((c) => c[0] === ID1);
      return del(id);
    };
    const done = await Promise.race([
      (h.call(IPC.hostsDelete, ID1) as Promise<void>).then(() => "done"),
      new Promise((r) => setTimeout(() => r("hang"), 500)),
    ]);
    expect(done).toBe("done");
    expect(invalidatedBefore).toBe(true);
    expect(h.srv.bodies.some((b) => b.startsWith("<Logout>"))).toBe(true);
    expect(h.hosts.has(ID1)).toBe(false);
  });
});

const SID = "0f0e0d0c-0b0a-4909-8807-060504030201";
const owner = () => ({ on: vi.fn(), removeListener: vi.fn() });

describe("console", () => {
  it("start passes the sender webContents and the validated parameters to the manager", async () => {
    const { h } = await withHost();
    const wc = owner();
    await h.callFrom(wc, IPC.consoleStart, SID, ID1, "vm-14");
    expect(h.consoles.start).toHaveBeenCalledWith(wc, SID, ID1, "vm-14");
  });

  it.each([
    ["session", ["not-a-uuid", ID1, "vm-14"], "session invalide"],
    ["vmId of a host", [SID, ID1, "host-9"], "vm invalide"],
    ["vmId with markup", [SID, ID1, "vm-1<"], "vm invalide"],
    ["unknown hostId", [SID, ID2, "vm-14"], "hote inconnu"],
  ])("start refuses an invalid %s", async (_n, args, msg) => {
    const { h } = await withHost();
    await expect(h.callFrom(owner(), IPC.consoleStart, ...args)).rejects.toThrow(msg);
    expect(h.consoles.start).not.toHaveBeenCalled();
  });

  it("start without a sender webContents is refused", async () => {
    const { h } = await withHost();
    await expect(h.call(IPC.consoleStart, SID, ID1, "vm-14")).rejects.toThrow("fenetre inconnue");
    expect(h.consoles.start).not.toHaveBeenCalled();
  });

  it("send and stop validate the session id and pass the sender; without a sender they are ignored", async () => {
    const { h } = await withHost();
    const wc = owner();
    const frame = new Uint8Array([1, 2]);
    await h.callFrom(wc, IPC.consoleSend, SID, frame);
    expect(h.consoles.send).toHaveBeenCalledWith(SID, frame, wc);
    await h.callFrom(wc, IPC.consoleStop, SID);
    expect(h.consoles.stop).toHaveBeenCalledWith(SID, wc);
    await expect(h.callFrom(wc, IPC.consoleSend, "x", frame)).rejects.toThrow("session invalide");
    await expect(h.callFrom(wc, IPC.consoleStop, 3)).rejects.toThrow("session invalide");
    await h.call(IPC.consoleSend, SID, frame);
    await h.call(IPC.consoleStop, SID);
    expect(h.consoles.send).toHaveBeenCalledTimes(1);
    expect(h.consoles.stop).toHaveBeenCalledTimes(1);
  });

  it("hostsDelete stops the consoles of the host", async () => {
    const { h } = await withHost();
    await h.call(IPC.hostsDelete, ID1);
    expect(h.consoles.stopHost).toHaveBeenCalledWith(ID1, CONSOLE_HOST_CHANGED);
    expect(h.closeConsoleWindows).toHaveBeenCalledWith(ID1);
    expect(h.cancelTransfers).toHaveBeenCalledWith(ID1);
  });

  it("hostsSave stops the consoles when the session is replaced, not on a rename", async () => {
    const { h } = await withHost();
    await h.call(IPC.hostsSave, draft({ id: ID1, name: "Renamed" }));
    expect(h.consoles.stopHost).not.toHaveBeenCalled();
    expect(h.closeConsoleWindows).not.toHaveBeenCalled();
    expect(h.cancelTransfers).not.toHaveBeenCalled();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: PW2 }));
    expect(h.cancelTransfers).toHaveBeenCalledWith(ID1);
    expect(h.consoles.stopHost).toHaveBeenCalledWith(ID1, CONSOLE_HOST_CHANGED);
    expect(h.closeConsoleWindows).toHaveBeenCalledWith(ID1);
    h.consoles.stopHost.mockClear();
    await h.call(IPC.hostsSave, draft({ id: ID1, password: undefined, tlsFingerprint: FP }));
    expect(h.consoles.stopHost).toHaveBeenCalledWith(ID1, CONSOLE_HOST_CHANGED);
  });

  it("a session that gets blocked stops the consoles of its host", async () => {
    const { h } = await withHost({ password: "wrong" });
    await expect((await h.sessions.get(ID1)).login()).rejects.toThrow();
    expect(h.consoles.stopHost).toHaveBeenCalledWith(ID1, CONSOLE_BLOCKED);
    expect(h.closeConsoleWindows).toHaveBeenCalledWith(ID1);
  });

  it("a dropped session that gets blocked does not stop the consoles again", async () => {
    const { h } = await withHost();
    const s = await h.sessions.get(ID1);
    h.srv.password = "other";
    await h.sessions.drop(ID1);
    await expect(s.login()).rejects.toThrow();
    expect(h.consoles.stopHost).not.toHaveBeenCalledWith(ID1, CONSOLE_BLOCKED);
  });

  it("consoleDetach stops the panel consoles of the VM before opening the window", async () => {
    const { h } = await withHost();
    await h.call(IPC.consoleDetach, ID1, "vm-14", "web 01");
    expect(h.consoles.stopVm).toHaveBeenCalledWith(ID1, "vm-14", "console detachee");
    expect(h.calls).toEqual(["stopVm", "detach"]);
    await expect(h.call(IPC.consoleDetach, ID1, "host-9", "a")).rejects.toThrow("vm invalide");
    expect(h.consoles.stopVm).toHaveBeenCalledTimes(1);
  });

  it("consoleWindow validates, then opens the window with the host, its session and the VM", async () => {
    const { h, saved } = await withHost();
    await h.call(IPC.consoleWindow, ID1, "vm-14", "web 01");
    expect(h.consoleWindow).toHaveBeenCalledTimes(1);
    const [hostArg, sessionArg, vmArg] = h.consoleWindow.mock.calls[0] ?? [];
    expect(hostArg).toEqual(saved);
    expect(sessionArg).toBe(await h.sessions.get(ID1));
    expect(vmArg).toEqual({ id: "vm-14", name: "web 01" });
    await expect(h.call(IPC.consoleWindow, ID2, "vm-14", "a")).rejects.toThrow("hote inconnu");
    await expect(h.call(IPC.consoleWindow, ID1, "host-9", "a")).rejects.toThrow("vm invalide");
    await expect(h.call(IPC.consoleWindow, ID1, "vm-14", "")).rejects.toThrow("nom de VM invalide");
    await expect(h.call(IPC.consoleWindow, ID1, "vm-14", "x".repeat(256))).rejects.toThrow("nom de VM invalide");
    await expect(h.call(IPC.consoleWindow, ID1, "vm-14", "a\nb")).rejects.toThrow("nom de VM invalide");
    expect(h.consoleWindow).toHaveBeenCalledTimes(1);
  });

  it("consoleWindow on a blocked host sends no Login and opens nothing", async () => {
    const { h } = await withHost({ password: "wrong" });
    await expect((await h.sessions.get(ID1)).login()).rejects.toThrow();
    const n = h.logins();
    h.consoleWindow.mockImplementation(async (_host, s) => {
      await s.call("<CurrentTime/>");
    });
    await expect(h.call(IPC.consoleWindow, ID1, "vm-14", "a")).rejects.toThrow();
    expect(h.logins()).toBe(n);
  });
});
