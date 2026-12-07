import net from "node:net";
import tls from "node:tls";

import type { TlsProbe } from "../../common/types";

export function defaultCa(): string[] {
  return [...tls.getCACertificates("default"), ...tls.getCACertificates("system")];
}

export function normalizeFingerprint(fp: string): string {
  const hex = fp.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  return hex.match(/.{1,2}/g)?.join(":") ?? "";
}

export function serverName(address: string): string | undefined {
  return net.isIP(address) ? undefined : address;
}

/** The address as the host part of a URL: an IPv6 literal goes in brackets. */
export function urlHost(address: string): string {
  return net.isIPv6(address) ? `[${address}]` : address;
}

function dn(o: Record<string, string | string[] | undefined> | undefined): string {
  if (!o) return "";
  return Object.entries(o)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`)
    .join(", ");
}

export function probeTls(address: string, port: number, timeoutMs = 10000, ca?: string[]): Promise<TlsProbe> {
  return new Promise((resolve, reject) => {
    const servername = serverName(address);
    const socket = tls.connect({ host: address, port, rejectUnauthorized: false, servername, ca: ca ?? defaultCa() });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timeout"));
    }, timeoutMs);
    socket.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const c = socket.getPeerCertificate();
      let error: string | undefined;
      if (!socket.authorized) {
        error = String(socket.authorizationError ?? "untrusted");
      } else {
        const idErr = tls.checkServerIdentity(address, c);
        if (idErr) error = idErr.message;
      }
      const result: TlsProbe = {
        trusted: error === undefined,
        fingerprint: normalizeFingerprint(c.fingerprint256 ?? ""),
        subject: dn(c.subject),
        issuer: dn(c.issuer),
        validTo: c.valid_to ?? "",
        ...(error ? { error } : {}),
      };
      socket.destroy();
      resolve(result);
    });
  });
}
