import { randomUUID, X509Certificate } from "node:crypto";
import net from "node:net";
import { moRefType } from "../common/inventory";
import { isMoRef } from "../common/validate";
import { child, children, text, xmlEscape } from "../common/xml";
import { normalizeFingerprint } from "./vim/tls";

import type { HostConfig } from "../common/types";
import type { VimCaller } from "./vim/inventory";

/** What the window needs of an Electron Certificate: the PEM and its issuer chain. */
export interface CertificateLike {
  data: string;
  issuerCert?: CertificateLike;
}

/** The part of Electron's certificate verify request the window reads. */
export interface CertificateRequest {
  hostname: string;
  certificate: CertificateLike;
  /** Chromium's own verdict, "net::OK" when the system trusts the chain for the name. */
  verificationResult: string;
}

type VerifyProc = (request: CertificateRequest, callback: (verificationResult: number) => void) => void;

type Listener = (...args: any[]) => void;

/** The part of an Electron session the window uses. */
export interface ConsoleWindowSession {
  setCertificateVerifyProc(proc: VerifyProc | null): void;
  setPermissionRequestHandler(
    handler: ((wc: any, permission: string, callback: (granted: boolean) => void) => void) | null,
  ): void;
  setPermissionCheckHandler(handler: ((wc: any, permission: string) => boolean) | null): void;
  webRequest: {
    onBeforeRequest(
      listener: ((details: { url: string }, callback: (r: { cancel?: boolean }) => void) => void) | null,
    ): void;
  };
  on(event: "will-download", listener: Listener): unknown;
  clearStorageData(): Promise<void>;
}

/** The part of an Electron BrowserWindow the window uses. */
export interface ConsoleBrowserWindow {
  webContents: {
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
    on(event: "will-navigate" | "will-redirect" | "did-navigate", listener: Listener): unknown;
  };
  on(event: "closed", listener: () => void): unknown;
  loadURL(url: string): Promise<void>;
  close(): void;
}

/** The console windows open, per host, so that they close with the host's session. */
export class ConsoleWindows {
  private readonly byHost = new Map<string, Set<ConsoleBrowserWindow>>();

  track(hostId: string, win: ConsoleBrowserWindow): void {
    let set = this.byHost.get(hostId);
    if (!set) {
      set = new Set();
      this.byHost.set(hostId, set);
    }
    set.add(win);
    win.on("closed", () => {
      const current = this.byHost.get(hostId);
      current?.delete(win);
      if (current?.size === 0) this.byHost.delete(hostId);
    });
  }

  /** Closes the windows of the host, or every window without hostId. */
  close(hostId?: string): void {
    const sets = hostId === undefined ? [...this.byHost.values()] : [this.byHost.get(hostId)];
    for (const set of sets) {
      for (const win of [...(set ?? [])]) {
        try {
          win.close();
        } catch {
          // Already destroyed.
        }
      }
    }
  }
}

export interface ConsoleWindowOptions {
  title: string;
  width: number;
  height: number;
  webPreferences: { partition: string; sandbox: true; contextIsolation: true; nodeIntegration: false };
}

export interface ConsoleWindowDeps {
  BrowserWindow: new (opts: ConsoleWindowOptions) => ConsoleBrowserWindow;
  fromPartition: (partition: string) => ConsoleWindowSession;
  /** The host's vCenter session, read for content.about.instanceUuid only. */
  session: Pick<VimCaller, "call" | "serviceContent">;
  windows: ConsoleWindows;
  newId?: () => string;
}

export interface ConsoleVm {
  id: string;
  name: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNEXPECTED = "reponse inattendue du vCenter";
const ACCEPT = 0;
const REFUSE = -2;
const CHROMIUM = -3;
const MAX_CHAIN = 10;
/** The only permission the web console gets: copy from the guest to the local clipboard. */
const ALLOWED_PERMISSION = "clipboard-sanitized-write";
const LOCAL_SCHEMES = new Set(["data:", "blob:", "devtools:"]);
const NET_SCHEMES: Record<string, string> = { "https:": "https:", "wss:": "https:", "http:": "http:", "ws:": "http:" };

/** One read per vCenter session: the session object is the key, so a new session reads it again. */
const uuidCache = new WeakMap<object, Promise<string>>();

async function readInstanceUuid(s: Pick<VimCaller, "call" | "serviceContent">): Promise<string> {
  const sc = await s.serviceContent();
  const resp = await s.call(
    `<RetrievePropertiesEx><_this type="PropertyCollector">${xmlEscape(sc.propertyCollector)}</_this>` +
      `<specSet><propSet><type>ServiceInstance</type><all>false</all><pathSet>content.about.instanceUuid</pathSet></propSet>` +
      `<objectSet><obj type="ServiceInstance">ServiceInstance</obj><skip>false</skip></objectSet></specSet>` +
      `<options/></RetrievePropertiesEx>`,
  );
  const objects = child(resp, "returnval") ? children(child(resp, "returnval")!, "objects") : [];
  for (const o of objects) {
    for (const p of children(o, "propSet")) {
      if (text(p, "name") !== "content.about.instanceUuid") continue;
      const v = text(p, "val")?.trim() ?? "";
      if (UUID.test(v)) return v.toLowerCase();
    }
  }
  throw new Error(UNEXPECTED);
}

/** content.about.instanceUuid of the vCenter, the serverGuid of the web console. */
export function instanceUuid(s: Pick<VimCaller, "call" | "serviceContent">): Promise<string> {
  const cached = uuidCache.get(s);
  if (cached) return cached;
  const p = readInstanceUuid(s);
  uuidCache.set(s, p);
  p.catch(() => {
    if (uuidCache.get(s) === p) uuidCache.delete(s);
  });
  return p;
}

const urlHost = (address: string): string => (net.isIPv6(address) ? `[${address}]` : address);

export function consoleUrl(host: Pick<HostConfig, "address" | "port">, vm: ConsoleVm, serverGuid: string): string {
  return (
    `https://${urlHost(host.address)}:${host.port}/ui/webconsole.html?vmId=${encodeURIComponent(vm.id)}` +
    `&vmName=${encodeURIComponent(vm.name)}&serverGuid=${encodeURIComponent(serverGuid)}` +
    `&locale=fr_FR&numMksConnections=1`
  );
}

const originOf = (url: unknown): string | undefined => {
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

/** Origin with ws/wss read as http/https, so that the console WebSocket matches the page. */
function netOrigin(url: string): string | undefined {
  try {
    const u = new URL(url);
    const scheme = NET_SCHEMES[u.protocol];
    if (!scheme) return undefined;
    const port = u.port === "" || (scheme === "https:" && u.port === "443") ? "" : `:${u.port}`;
    return `${scheme}//${u.hostname.toLowerCase()}${port}`;
  } catch {
    return undefined;
  }
}

/** Local schemes pass; network requests only to the vCenter origin; anything else is cancelled. */
export function allowedRequest(url: string, origin: string): boolean {
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(url)?.[0].toLowerCase();
  if (scheme && LOCAL_SCHEMES.has(scheme)) return true;
  const o = netOrigin(url);
  return o !== undefined && o === netOrigin(origin);
}

const sameHost = (a: string, b: string): boolean =>
  a.replace(/^\[|\]$/g, "").toLowerCase() === b.replace(/^\[|\]$/g, "").toLowerCase();

const isValidNow = (c: X509Certificate, now: number): boolean =>
  Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo);

function parseChain(cert: CertificateLike): X509Certificate[] {
  const out: X509Certificate[] = [];
  let c: CertificateLike | undefined = cert;
  while (c && out.length < MAX_CHAIN) {
    out.push(new X509Certificate(c.data));
    c = c.issuerCert;
  }
  return out;
}

function parseCas(pem: string): X509Certificate[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map((b) => new X509Certificate(b));
}

/** The leaf is valid for the name, and its chain leads, signature by signature, to one of the given CAs. */
function chainsTo(req: CertificateRequest, address: string, extraCa: string): boolean {
  const chain = parseChain(req.certificate);
  const cas = parseCas(extraCa);
  const leaf = chain[0];
  if (!leaf || cas.length === 0) return false;
  const nameOk = net.isIP(address) ? leaf.checkIP(address) !== undefined : leaf.checkHost(address) !== undefined;
  if (!nameOk) return false;
  const now = Date.now();
  const issued = (sub: X509Certificate, iss: X509Certificate) =>
    sub.checkIssued(iss) && sub.verify(iss.publicKey) && isValidNow(iss, now);
  let current = leaf;
  if (!isValidNow(current, now)) return false;
  for (let depth = 0; depth < MAX_CHAIN; depth++) {
    if (cas.some((ca) => issued(current, ca) || current.raw.equals(ca.raw))) return true;
    const next = chain.find((c) => c !== current && c.ca && issued(current, c));
    if (!next) return false;
    current = next;
  }
  return false;
}

/** Accepts only the vCenter's certificate, by the host's trust: pinned leaf, extraCa chain, or system trust. */
export function verifyProc(host: Pick<HostConfig, "address" | "tlsFingerprint" | "extraCa">): VerifyProc {
  return (req, callback) => {
    let verdict = REFUSE;
    try {
      if (sameHost(req.hostname, host.address)) {
        if (host.tlsFingerprint) {
          const fp = normalizeFingerprint(new X509Certificate(req.certificate.data).fingerprint256);
          if (fp === normalizeFingerprint(host.tlsFingerprint)) verdict = ACCEPT;
        } else if (host.extraCa) {
          if (chainsTo(req, host.address, host.extraCa)) verdict = ACCEPT;
        } else if (req.verificationResult === "net::OK") {
          verdict = CHROMIUM;
        }
      }
    } catch {
      verdict = REFUSE;
    }
    callback(verdict);
  };
}

/**
 * Opens the vCenter web console of the VM in a window of its own, in a throwaway partition. No password nor ticket
 * goes to the window: the user logs in on the vCenter SSO page.
 */
export async function openConsoleWindow(deps: ConsoleWindowDeps, host: HostConfig, vm: ConsoleVm): Promise<void> {
  if (!isMoRef(vm.id) || moRefType(vm.id) !== "VirtualMachine") throw new Error("vm invalide");
  const url = consoleUrl(host, vm, await instanceUuid(deps.session));
  const origin = originOf(url);
  const partition = `vsphere-console-${(deps.newId ?? randomUUID)()}`;
  const ses = deps.fromPartition(partition);
  ses.setCertificateVerifyProc(verifyProc(host));
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === ALLOWED_PERMISSION));
  ses.setPermissionCheckHandler((_wc, permission) => permission === ALLOWED_PERMISSION);
  // Frames, scripts, XHR and WebSockets included: nothing leaves for another origin.
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !allowedRequest(details.url, origin ?? "") });
  });
  ses.on("will-download", (event: { preventDefault(): void }) => event.preventDefault());
  const win = new deps.BrowserWindow({
    title: `Console ${vm.name}`,
    width: 1280,
    height: 860,
    webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  deps.windows.track(host.id, win);
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  const guard = (event: { preventDefault(): void; url?: string }, legacyUrl?: string) => {
    if (originOf(event?.url ?? legacyUrl) !== origin) event.preventDefault();
  };
  wc.on("will-navigate", guard);
  wc.on("will-redirect", guard);
  // After the SSO login the vCenter lands on its home page, not on the console asked for: reload it once.
  let reloaded = false;
  wc.on("did-navigate", (_event: unknown, to: unknown) => {
    if (reloaded || typeof to !== "string" || originOf(to) !== origin) return;
    const path = new URL(to).pathname;
    if (!path.startsWith("/ui/") || path === "/ui/webconsole.html" || path.startsWith("/ui/login")) return;
    reloaded = true;
    void win.loadURL(url).catch(() => undefined);
  });
  win.on("closed", () => {
    ses.setCertificateVerifyProc(null);
    ses.webRequest.onBeforeRequest(null);
    void ses.clearStorageData().catch(() => undefined);
  });
  // A failed load (certificate refused, vCenter unreachable) shows in the window itself.
  void win.loadURL(url).catch(() => undefined);
}
