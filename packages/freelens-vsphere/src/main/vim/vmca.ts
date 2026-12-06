import { X509Certificate } from "node:crypto";
import zlib from "node:zlib";
import { httpsRequest, TransportError } from "./http";
import { DEFAULT_TIMEOUT_MS } from "./tls";

const MAX_ZIP = 1024 * 1024;
const MAX_ENTRY = 1024 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_KEPT = 64;
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const bad = (): never => {
  throw new Error("archive invalide");
};

/**
 * Minimal zip reader: end of central directory, central entries, local headers, stored (0) and deflate (8).
 * No zip64, no encryption. Only entries accepted by keep are decompressed. Against amplification: at most 64
 * entries kept, 4 Mio decompressed in all, and two central entries may not share a local header.
 */
export function readZip(buf: Buffer, keep: (name: string) => boolean): { name: string; data: Buffer }[] {
  if (buf.length > MAX_ZIP) throw new Error("archive trop volumineuse");
  if (buf.length < 22) return bad();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return bad();
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES || cdOffset + cdSize > eocd) return bad();

  const out: { name: string; data: Buffer }[] = [];
  const offsets = new Set<number>();
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== CENTRAL) return bad();
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > eocd) return bad();
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (!keep(name)) continue;
    if (flags & 1) return bad();
    if (size > MAX_ENTRY) throw new Error("entree trop volumineuse");
    if (out.length >= MAX_KEPT || total + size > MAX_TOTAL) throw new Error("archive trop volumineuse");
    if (offsets.has(local)) return bad();
    offsets.add(local);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) return bad();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compSize > buf.length) return bad();
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
      } catch {
        return bad();
      }
    } else {
      continue;
    }
    if (data.length !== size) return bad();
    total += size;
    out.push({ name, data });
  }
  return out;
}

const CERT_ENTRY = /^certs\/(?:[^/]+\/)?[^/]+\.0(?:\.crt)?$/;

/**
 * Downloads /certs/download.zip with the connection pinned on leafFingerprint (the leaf the user just saw) and
 * returns, as PEM, the CA certificates of the archive that issued and signed that leaf.
 */
export async function fetchVmcaRoots(
  address: string,
  port: number,
  leafFingerprint: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string[]> {
  const res = await httpsRequest(
    address,
    port,
    { method: "GET", path: "/certs/download.zip", maxBodyBytes: MAX_ZIP },
    { tlsFingerprint: leafFingerprint, timeoutMs },
  );
  if (res.status !== 200) throw new TransportError(`HTTP ${res.status}`, res.status);
  if (!res.peerCert) throw new TransportError("certificat du vCenter absent");
  const leaf = new X509Certificate(res.peerCert);
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const e of readZip(res.body, (n) => CERT_ENTRY.test(n))) {
    let ca: X509Certificate;
    try {
      ca = new X509Certificate(e.data);
    } catch {
      continue;
    }
    if (!ca.ca || seen.has(ca.fingerprint256)) continue;
    if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) continue;
    seen.add(ca.fingerprint256);
    roots.push(ca.toString());
  }
  if (roots.length === 0) throw new TransportError("aucune autorite du vCenter ne signe ce certificat");
  return roots;
}
