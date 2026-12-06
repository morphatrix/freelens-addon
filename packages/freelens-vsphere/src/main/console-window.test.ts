import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { makeCa, makeLeaf } from "../../test/vim-server";
import { parseXml } from "../common/xml";
import { ConsoleWindows, consoleUrl, instanceUuid, openConsoleWindow } from "./console-window";

import type { HostConfig } from "../common/types";
import type { XmlNode } from "../common/xml";
import type { CertificateRequest, ConsoleWindowDeps } from "./console-window";

const UUID = "aa1b2c3d-1111-4222-8333-444455556666";
const ID = "0f0e0d0c-0b0a-4909-8807-060504030201";

const host = (over: Partial<HostConfig> = {}): HostConfig => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "VC",
  address: "localhost",
  port: 443,
  username: "adm@corp.lan",
  ...over,
});

const uuidResponse = (val: string): XmlNode =>
  parseXml(
    `<RetrievePropertiesExResponse><returnval><objects><obj type="ServiceInstance">ServiceInstance</obj>` +
      `<propSet><name>content.about.instanceUuid</name><val xsi:type="xsd:string">${val}</val></propSet>` +
      `</objects></returnval></RetrievePropertiesExResponse>`,
  );

function vimSession(val = UUID) {
  const bodies: string[] = [];
  return {
    bodies,
    call: vi.fn(async (b: string) => {
      bodies.push(b);
      return uuidResponse(val);
    }),
    serviceContent: vi.fn(async () => ({ propertyCollector: "propertyCollector" }) as never),
  };
}

type Listener = (...a: any[]) => void;

function fakes() {
  const windows: FakeWindow[] = [];
  const sessions: { partition: string; s: FakeSession }[] = [];
  class FakeSession {
    proc?: (req: CertificateRequest, cb: (code: number) => void) => void;
    cleared = 0;
    permissionRequest?: (wc: unknown, permission: string, cb: (granted: boolean) => void) => void;
    permissionCheck?: (wc: unknown, permission: string) => boolean;
    beforeRequest?: (details: { url: string }, cb: (r: { cancel?: boolean }) => void) => void;
    events = new Map<string, Listener[]>();
    webRequest = {
      onBeforeRequest: (fn: FakeSession["beforeRequest"] | null) => {
        this.beforeRequest = fn ?? undefined;
      },
    };
    setPermissionRequestHandler(fn: FakeSession["permissionRequest"] | null) {
      this.permissionRequest = fn ?? undefined;
    }
    setPermissionCheckHandler(fn: FakeSession["permissionCheck"] | null) {
      this.permissionCheck = fn ?? undefined;
    }
    on(ev: string, fn: Listener) {
      this.events.set(ev, [...(this.events.get(ev) ?? []), fn]);
    }
    setCertificateVerifyProc(p: FakeSession["proc"] | null) {
      this.proc = p ?? undefined;
    }
    async clearStorageData() {
      this.cleared++;
    }
  }
  class FakeWindow {
    listeners = new Map<string, Listener[]>();
    wc = new Map<string, Listener[]>();
    loaded: string[] = [];
    closeCalls = 0;
    openHandler?: (d: { url: string }) => { action: string };
    webContents = {
      setWindowOpenHandler: (h: (d: { url: string }) => { action: "deny" }) => {
        this.openHandler = h;
      },
      on: (ev: string, fn: Listener) => {
        this.wc.set(ev, [...(this.wc.get(ev) ?? []), fn]);
      },
    };
    constructor(readonly opts: any) {
      windows.push(this);
    }
    on(ev: string, fn: Listener) {
      this.listeners.set(ev, [...(this.listeners.get(ev) ?? []), fn]);
    }
    close() {
      this.closeCalls++;
      this.emit("closed");
    }
    async loadURL(url: string) {
      this.loaded.push(url);
    }
    emit(ev: string, ...a: unknown[]) {
      for (const fn of this.listeners.get(ev) ?? []) fn(...a);
    }
    emitWc(ev: string, ...a: unknown[]) {
      for (const fn of this.wc.get(ev) ?? []) fn(...a);
    }
  }
  const tracker = new ConsoleWindows();
  const deps = (session = vimSession()): ConsoleWindowDeps => ({
    windows: tracker,
    BrowserWindow: FakeWindow,
    fromPartition: (partition: string) => {
      const s = new FakeSession();
      sessions.push({ partition, s });
      return s;
    },
    session,
    newId: () => ID,
  });
  return { windows, sessions, deps, tracker };
}

const URL_OK =
  `https://localhost:443/ui/webconsole.html?vmId=vm-14&vmName=${encodeURIComponent("web 01 & co/é")}` +
  `&serverGuid=${UUID}&locale=fr_FR&numMksConnections=1`;

describe("instanceUuid", () => {
  it("reads content.about.instanceUuid of ServiceInstance once per vCenter session", async () => {
    const s = vimSession();
    expect(await instanceUuid(s)).toBe(UUID);
    expect(await instanceUuid(s)).toBe(UUID);
    expect(s.call).toHaveBeenCalledTimes(1);
    expect(s.bodies[0]).toContain(`<_this type="PropertyCollector">propertyCollector</_this>`);
    expect(s.bodies[0]).toContain("<type>ServiceInstance</type>");
    expect(s.bodies[0]).toContain("<pathSet>content.about.instanceUuid</pathSet>");
    expect(s.bodies[0]).toContain(`<obj type="ServiceInstance">ServiceInstance</obj>`);
    const other = vimSession();
    await instanceUuid(other);
    expect(other.call).toHaveBeenCalledTimes(1);
  });

  it("rejects an answer that is not a UUID, and retries after a failure", async () => {
    const s = vimSession("../x?y");
    await expect(instanceUuid(s)).rejects.toThrow("reponse inattendue du vCenter");
    await expect(instanceUuid(s)).rejects.toThrow("reponse inattendue du vCenter");
    expect(s.call).toHaveBeenCalledTimes(2);
  });
});

describe("consoleUrl", () => {
  it("builds the webconsole URL, with brackets for IPv6", () => {
    expect(consoleUrl(host(), { id: "vm-14", name: "web 01 & co/é" }, UUID)).toBe(URL_OK);
    expect(consoleUrl(host({ address: "fd00::5", port: 8443 }), { id: "vm-1", name: "a" }, UUID)).toBe(
      `https://[fd00::5]:8443/ui/webconsole.html?vmId=vm-1&vmName=a&serverGuid=${UUID}&locale=fr_FR&numMksConnections=1`,
    );
  });
});

describe("openConsoleWindow", () => {
  it("opens an isolated window on the console URL, with no preload, in a non-persistent partition", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "web 01 & co/é" });
    expect(f.windows).toHaveLength(1);
    const w = f.windows[0]!;
    const wp = w.opts.webPreferences;
    expect(wp.partition).toBe(`vsphere-console-${ID}`);
    expect(wp.partition.startsWith("persist:")).toBe(false);
    expect(wp.sandbox).toBe(true);
    expect(wp.contextIsolation).toBe(true);
    expect(wp.nodeIntegration).toBe(false);
    expect(wp.preload).toBeUndefined();
    expect(f.sessions[0]?.partition).toBe(`vsphere-console-${ID}`);
    expect(w.loaded).toEqual([URL_OK]);
    expect(w.openHandler?.({ url: "https://evil.example/" })).toEqual({ action: "deny" });
  });

  it("refuses a navigation or a redirect to another origin", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "a" });
    const w = f.windows[0]!;
    for (const ev of ["will-navigate", "will-redirect"]) {
      const bad = { preventDefault: vi.fn(), url: "https://evil.example/ui/" };
      w.emitWc(ev, bad, bad.url);
      expect(bad.preventDefault).toHaveBeenCalled();
      const port = { preventDefault: vi.fn(), url: "https://localhost:8443/ui/" };
      w.emitWc(ev, port, port.url);
      expect(port.preventDefault).toHaveBeenCalled();
      const good = { preventDefault: vi.fn(), url: "https://localhost/websso/SAML2/SSO/vsphere.local" };
      w.emitWc(ev, good, good.url);
      expect(good.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("reloads the console URL once when the SSO login lands on /ui/", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "web 01 & co/é" });
    const w = f.windows[0]!;
    w.emitWc("did-navigate", {}, "https://localhost/websso/SAML2/SSO/vsphere.local?SAMLRequest=x");
    w.emitWc("did-navigate", {}, "https://localhost/ui/login");
    w.emitWc("did-navigate", {}, URL_OK);
    expect(w.loaded).toEqual([URL_OK]);
    w.emitWc("did-navigate", {}, "https://localhost/ui/");
    expect(w.loaded).toEqual([URL_OK, URL_OK]);
    w.emitWc("did-navigate", {}, "https://localhost/ui/#?extensionId=x");
    expect(w.loaded).toHaveLength(2);
  });

  it("clears the partition storage when the window is closed", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "a" });
    expect(f.sessions[0]?.s.cleared).toBe(0);
    f.windows[0]!.emit("closed");
    expect(f.sessions[0]?.s.cleared).toBe(1);
  });

  it("grants only the sanitized clipboard write permission", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "a" });
    const s = f.sessions[0]!.s;
    const asked = (perm: string) => {
      let granted: boolean | undefined;
      s.permissionRequest?.({}, perm, (g) => {
        granted = g;
      });
      return granted;
    };
    expect(asked("clipboard-sanitized-write")).toBe(true);
    for (const perm of ["clipboard-read", "media", "notifications", "geolocation", "openExternal", "fullscreen"]) {
      expect(asked(perm)).toBe(false);
      expect(s.permissionCheck?.({}, perm)).toBe(false);
    }
    expect(s.permissionCheck?.({}, "clipboard-sanitized-write")).toBe(true);
  });

  it("locks every request, frames and sub-resources included, to the vCenter origin", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "a" });
    const s = f.sessions[0]!.s;
    const cancelled = (url: string) => {
      let r: { cancel?: boolean } | undefined;
      s.beforeRequest?.({ url }, (x) => {
        r = x;
      });
      if (!r) throw new Error("no answer");
      return r.cancel === true;
    };
    expect(cancelled("https://localhost/ui/webconsole.html")).toBe(false);
    expect(cancelled("https://localhost:443/ui/x.js")).toBe(false);
    expect(cancelled("wss://localhost/ticket/abc")).toBe(false);
    expect(cancelled("wss://LOCALHOST:443/x")).toBe(false);
    expect(cancelled("data:image/png;base64,AAAA")).toBe(false);
    expect(cancelled("blob:https://localhost/1234")).toBe(false);
    expect(cancelled("devtools://devtools/bundled/x")).toBe(false);
    expect(cancelled("http://localhost/ui/")).toBe(true);
    expect(cancelled("ws://localhost/x")).toBe(true);
    expect(cancelled("https://localhost:8443/x")).toBe(true);
    expect(cancelled("wss://10.0.0.49/ticket/abc")).toBe(true);
    expect(cancelled("https://evil.example/x")).toBe(true);
    expect(cancelled("file:///etc/passwd")).toBe(true);
    expect(cancelled("ftp://localhost/x")).toBe(true);
    expect(cancelled("not a url")).toBe(true);
  });

  it("refuses every download", async () => {
    const f = fakes();
    await openConsoleWindow(f.deps(), host(), { id: "vm-14", name: "a" });
    const e = { preventDefault: vi.fn() };
    for (const fn of f.sessions[0]!.s.events.get("will-download") ?? []) fn(e, {}, {});
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("tracks the windows per host and closes them on demand", async () => {
    const f = fakes();
    const d = f.deps();
    await openConsoleWindow(d, host(), { id: "vm-14", name: "a" });
    await openConsoleWindow(d, host(), { id: "vm-15", name: "b" });
    await openConsoleWindow(d, host({ id: "22222222-2222-4222-8222-222222222222" }), { id: "vm-16", name: "c" });
    const [w1, w2, w3] = f.windows;
    f.tracker.close("11111111-1111-4111-8111-111111111111");
    expect([w1!.closeCalls, w2!.closeCalls, w3!.closeCalls]).toEqual([1, 1, 0]);
    expect(f.sessions[0]?.s.cleared).toBe(1);
    f.tracker.close("11111111-1111-4111-8111-111111111111");
    expect(w1!.closeCalls).toBe(1);
    w3!.emit("closed");
    f.tracker.close();
    expect(w3!.closeCalls).toBe(0);
    await openConsoleWindow(d, host(), { id: "vm-14", name: "a" });
    f.tracker.close();
    expect(f.windows[3]!.closeCalls).toBe(1);
  });

  it("refuses an invalid VM before opening anything", async () => {
    const f = fakes();
    await expect(openConsoleWindow(f.deps(), host(), { id: "host-9", name: "a" })).rejects.toThrow("vm invalide");
    expect(f.windows).toHaveLength(0);
  });

  describe("certificate check", () => {
    let vmca: { cert: string; key: string };
    let other: { cert: string; key: string };
    let leaf: { cert: string; key: string };
    let foreign: { cert: string; key: string };

    beforeAll(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-console-window-"));
      vmca = makeCa(dir, "Test VMCA");
      other = makeCa(dir, "Other CA");
      leaf = makeLeaf(dir, vmca);
      foreign = makeLeaf(dir, other);
    });

    const request = (cert: string, issuer?: string, over: Partial<CertificateRequest> = {}): CertificateRequest => ({
      hostname: "localhost",
      certificate: { data: cert, ...(issuer ? { issuerCert: { data: issuer } } : {}) },
      verificationResult: "net::ERR_CERT_AUTHORITY_INVALID",
      ...over,
    });

    async function verdict(h: HostConfig, req: CertificateRequest): Promise<number> {
      const f = fakes();
      await openConsoleWindow(f.deps(), h, { id: "vm-14", name: "a" });
      const proc = f.sessions[0]?.s.proc;
      if (!proc) throw new Error("no verify proc");
      let code: number | undefined;
      proc(req, (c) => {
        code = c;
      });
      return code ?? Number.NaN;
    }

    it("extraCa: accepts the vCenter certificate issued by it, refuses another", async () => {
      const h = host({ extraCa: vmca.cert });
      expect(await verdict(h, request(leaf.cert))).toBe(0);
      expect(await verdict(h, request(leaf.cert, vmca.cert))).toBe(0);
      expect(await verdict(h, request(foreign.cert, other.cert))).toBe(-2);
      // Chromium trusting it does not matter: only the chain to extraCa does.
      expect(await verdict(h, request(foreign.cert, other.cert, { verificationResult: "net::OK" }))).toBe(-2);
      // A certificate valid for the CA but not for the address of the host.
      expect(await verdict(h, request(leaf.cert, undefined, { hostname: "127.0.0.2" }))).toBe(-2);
    });

    it("pinned SHA-256: accepts only that leaf", async () => {
      const fp = new X509Certificate(leaf.cert).fingerprint256;
      const h = host({ tlsFingerprint: fp });
      expect(await verdict(h, request(leaf.cert))).toBe(0);
      expect(await verdict(h, request(foreign.cert, undefined, { verificationResult: "net::OK" }))).toBe(-2);
      expect(await verdict(h, request("garbage"))).toBe(-2);
    });

    it("system trust: follows Chromium, for the host's name only", async () => {
      expect(await verdict(host(), request(foreign.cert, undefined, { verificationResult: "net::OK" }))).toBe(-3);
      expect(await verdict(host(), request(foreign.cert))).toBe(-2);
      expect(
        await verdict(host(), request(foreign.cert, undefined, { verificationResult: "net::OK", hostname: "evil" })),
      ).toBe(-2);
    });
  });
});
