import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** OpenSSH SHA256 fingerprint of a wire-format public key blob. */
export function fingerprintOf(hostKey: Buffer): string {
  return `SHA256:${createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "")}`;
}

/** Key types in the order ssh2 negotiates them by default. */
const TYPE_PREFERENCE = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"];

function hostMatches(pattern: string, name: string): boolean {
  if (!pattern.startsWith("|1|")) return pattern === name;
  const [, , salt, hash] = pattern.split("|");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = createHmac("sha1", Buffer.from(salt, "base64")).update(name).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Fingerprint known_hosts records for the host, or undefined. When several key
 * types are recorded, the one ssh2 would negotiate first wins.
 */
export function knownHostsFingerprint(knownHostsText: string, address: string, port: number): string | undefined {
  const name = port === 22 ? address : `[${address}]:${port}`;
  let best: { rank: number; key: string } | undefined;
  for (const raw of knownHostsText.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("@")) continue;
    const [hosts, type, key] = line.split(/\s+/);
    if (!hosts || !type || !key) continue;
    if (!hosts.split(",").some((p) => hostMatches(p, name))) continue;
    const idx = TYPE_PREFERENCE.indexOf(type);
    const rank = idx === -1 ? TYPE_PREFERENCE.length : idx;
    if (!best || rank < best.rank) best = { rank, key };
  }
  return best && fingerprintOf(Buffer.from(best.key, "base64"));
}
