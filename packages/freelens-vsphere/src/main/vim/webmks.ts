import { X509Certificate } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { WebSocket } from "ws";
import { moRefType } from "../../common/inventory";
import { CONSOLE_REFUSED_PREFIX } from "../../common/types";
import { isAddress, isMoRef, isPort, MAX_INCOMING_FRAME_BYTES } from "../../common/validate";
import { child, text } from "../../common/xml";
import { chainsToCa, defaultCa, normalizeFingerprint, parsePemCerts, serverName } from "./tls";
import type { Duplex } from "node:stream";
import type { PeerCertificate } from "node:tls";

import type { VimCaller } from "./inventory";
import type { TlsOptions } from "./tls";

/** What main keeps of an AcquireTicket(webmks) answer; the ticket never leaves main. */
export interface WebmksTicket {
  ticket: string;
  host: string;
  port: number;
  /** SHA-1 of the ESXi leaf certificate, as the vCenter gives it (uppercase, colon-separated). */
  sslThumbprint: string;
}

export const OPEN_TIMEOUT_MS = 10_000;
const INVALID = "ticket console invalide";
const UNTRUSTED = "certificat ESXi non reconnu";
const TICKET_RE = /^[0-9a-f]{16,128}$/;
const SHA1_RE = /^([0-9A-F]{2}:){19}[0-9A-F]{2}$/;

const isVmRef = (id: unknown): id is string => isMoRef(id) && moRefType(id) === "VirtualMachine";

function checkTicket(t: WebmksTicket): void {
  if (!TICKET_RE.test(t.ticket) || !isAddress(t.host) || !isPort(t.port)) throw new Error(INVALID);
}

/** Asks the vCenter for a webmks ticket of the VM. The url field of the answer is ignored. */
export async function acquireWebmksTicket(s: Pick<VimCaller, "call">, vmId: string): Promise<WebmksTicket> {
  if (!isVmRef(vmId)) throw new Error("vm invalide");
  const resp = await s.call(
    `<AcquireTicket><_this type="VirtualMachine">${vmId}</_this><ticketType>webmks</ticketType></AcquireTicket>`,
  );
  const rv = child(resp, "returnval");
  const field = (name: string): string => (rv ? (text(rv, name) ?? "") : "").trim();
  const portText = field("port");
  const t: WebmksTicket = {
    ticket: field("ticket"),
    host: field("host"),
    port: /^\d{1,5}$/.test(portText) ? Number(portText) : Number.NaN,
    sslThumbprint: normalizeFingerprint(field("sslThumbprint")),
  };
  checkTicket(t);
  return t;
}

/** The peer chain as X509Certificate objects, leaf first (Node links each certificate to its issuer, the root to itself). */
function peerChain(socket: tls.TLSSocket): X509Certificate[] {
  const out: X509Certificate[] = [];
  let c: (PeerCertificate & { issuerCertificate?: PeerCertificate }) | undefined = socket.getPeerCertificate(true);
  while (c?.raw && out.length < 8) {
    out.push(new X509Certificate(c.raw));
    const next: PeerCertificate | undefined = c.issuerCertificate;
    if (!next || next === c) break;
    c = next;
  }
  return out;
}

/**
 * Opens wss://host:port/ticket/<ticket> with the subprotocol binary. The ESXi is accepted when, in this order, the SHA-1
 * of its leaf equals sslThumbprint, or its chain leads to the CA retained for this vCenter (extraCa, the VMCA, no name
 * check: the vCenter designates the ESXi), or its chain is valid for the system CAs and carries the name connected to.
 * A publicly trusted certificate for another name is refused. The socket stays corked until then, so nothing is sent to
 * an ESXi that is not recognized.
 */
export function openWebmks(t: WebmksTicket, opts: TlsOptions, timeoutMs = OPEN_TIMEOUT_MS): Promise<WebSocket> {
  try {
    checkTicket(t);
  } catch (e) {
    return Promise.reject(e);
  }
  const pin = normalizeFingerprint(t.sslThumbprint);
  const unreachable = () => new Error(`ESXi injoignable (${t.host}:${t.port})`);
  let untrusted = false;

  const connect = (): Duplex => {
    const socket = tls.connect({
      host: t.host,
      port: t.port,
      servername: serverName(t.host),
      // System CAs only: the extraCa verdict is made below, so that a public CA never passes without its name.
      ca: opts.ca ?? defaultCa(),
      // Everything is checked below, before the socket is uncorked.
      rejectUnauthorized: false,
    });
    socket.cork();
    socket.once("secureConnect", () => {
      let ok = false;
      try {
        const leaf = socket.getPeerCertificate();
        const sha1 = normalizeFingerprint(leaf.fingerprint ?? "");
        ok =
          (SHA1_RE.test(pin) && sha1 === pin) ||
          (!!opts.extraCa && chainsToCa(peerChain(socket), parsePemCerts(opts.extraCa))) ||
          (socket.authorized && tls.checkServerIdentity(t.host, leaf) === undefined);
      } catch {
        ok = false;
      }
      if (ok) {
        socket.uncork();
      } else {
        untrusted = true;
        socket.destroy(new Error(UNTRUSTED));
      }
    });
    return socket;
  };

  const urlHost = net.isIPv6(t.host) ? `[${t.host}]` : t.host;
  return new Promise<WebSocket>((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(`wss://${urlHost}:${t.port}/ticket/${t.ticket}`, ["binary"], {
      createConnection: connect,
      handshakeTimeout: timeoutMs,
      maxPayload: MAX_INCOMING_FRAME_BYTES,
      perMessageDeflate: false,
    });
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(e);
    };
    const timer = setTimeout(() => fail(unreachable()), timeoutMs);
    ws.on("error", () => fail(untrusted ? new Error(UNTRUSTED) : unreachable()));
    ws.once("unexpected-response", (_req, res) => {
      fail(new Error(`${CONSOLE_REFUSED_PREFIX} (HTTP ${res.statusCode ?? 0})`));
    });
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.removeAllListeners("error");
      // An unhandled error event would throw in main; keep a no-op until the consumer attaches.
      ws.on("error", () => {});
      resolve(ws);
    });
  });
}
