import net from "node:net";
import tls from "node:tls";

import type { TlsProbe } from "../../common/types";

export const DEFAULT_TIMEOUT_MS = 15_000;

/** How a connection to a vCenter is verified: pinned leaf, or CAs (default and system, plus extraCa) with name check. */
export interface TlsOptions {
  /** SHA-256 of the leaf certificate; when set, only that leaf is accepted and no CA is consulted. */
  tlsFingerprint?: string;
  /** PEM (one or more certificates) of the VMCA, trusted for this vCenter only. */
  extraCa?: string;
  /** Replaces the default and system CAs (tests). */
  ca?: string[];
  timeoutMs?: number;
}

export function defaultCa(): string[] {
  return [...tls.getCACertificates("default"), ...tls.getCACertificates("system")];
}

export function caList(ca?: string[], extraCa?: string): string[] {
  return [...(ca ?? defaultCa()), ...(extraCa ? [extraCa] : [])];
}

export function normalizeFingerprint(fp: string): string {
  const hex = fp.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  return hex.match(/.{1,2}/g)?.join(":") ?? "";
}

export const isFingerprint = (fp: string): boolean => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp);

export function serverName(address: string): string | undefined {
  return net.isIP(address) ? undefined : address;
}

function dn(o: Record<string, string | string[] | undefined> | undefined): string {
  if (!o) return "";
  return Object.entries(o)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`)
    .join(", ");
}

/** Reads the leaf certificate and says whether the CAs (plus extraCa) and the name would accept it. Sends no HTTP. */
export function probeTls(
  address: string,
  port: number,
  opts: { timeoutMs?: number; ca?: string[]; extraCa?: string } = {},
): Promise<TlsProbe> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const servername = serverName(address);
    const socket = tls.connect({
      host: address,
      port,
      rejectUnauthorized: false,
      servername,
      ca: caList(opts.ca, opts.extraCa),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timeout"));
    }, timeoutMs);
    socket.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new Error(`connexion impossible: ${e.code ?? "erreur"}`));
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
