import net from "node:net";
import tls from "node:tls";
import { WebSocket } from "ws";
import { moRefType } from "../../common/inventory";
import { isAddress, isMoRef, isPort, MAX_INCOMING_FRAME_BYTES } from "../../common/validate";
import { child, text } from "../../common/xml";
import { caList, normalizeFingerprint, serverName } from "./tls";
import type { Duplex } from "node:stream";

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

/**
 * Opens wss://host:port/ticket/<ticket> with the subprotocol binary. The ESXi is accepted when its chain is valid for
 * the CAs of the vCenter (no name check: the vCenter designates the ESXi), or else when the SHA-1 of its leaf equals
 * sslThumbprint. The socket stays corked until then, so nothing is sent to an ESXi that is not recognized.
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
      ca: caList(opts.ca, opts.extraCa),
      // No name check: the vCenter designates the ESXi, whose certificate need not carry the address it gives.
      checkServerIdentity: () => undefined,
      // Checked below, before the socket is uncorked: chain, or else the SHA-1 of the ticket.
      rejectUnauthorized: false,
    });
    socket.cork();
    socket.once("secureConnect", () => {
      const sha1 = normalizeFingerprint(socket.getPeerCertificate().fingerprint ?? "");
      if (socket.authorized || (SHA1_RE.test(pin) && sha1 === pin)) {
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
      fail(new Error(`console refusee par l ESXi (HTTP ${res.statusCode ?? 0})`));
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
