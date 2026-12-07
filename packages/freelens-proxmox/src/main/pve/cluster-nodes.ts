import { isNodeName } from "../../common/validate";
import { FINGERPRINT, MAX_FALLBACKS } from "../hosts/registry";
import { resolveHostIps } from "../ipc-storage";
import { normalizeFingerprint } from "./tls";

import type { HostFallback } from "../../common/types";
import type { PveTransport } from "./client";

export interface Learned {
  primaryNode?: string;
  fallbacks: HostFallback[];
}

interface ClusterEntry {
  type?: string;
  name?: string;
  ip?: string;
  online?: number | boolean;
  local?: number | boolean;
}

interface CertInfo {
  filename?: string;
  fingerprint?: string;
}

/** Fingerprint of the certificate pveproxy serves: pveproxy-ssl.pem if present, else pve-ssl.pem. */
function proxyFingerprint(certs: CertInfo[]): string | undefined {
  const cert = certs.find((c) => c.filename === "pveproxy-ssl.pem") ?? certs.find((c) => c.filename === "pve-ssl.pem");
  if (typeof cert?.fingerprint !== "string") return undefined;
  const fp = normalizeFingerprint(cert.fingerprint);
  return FINGERPRINT.test(fp) ? fp : undefined;
}

const normalizeIp = (a: string) =>
  a
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();

/**
 * Learns the other nodes of the cluster from the node the transport talks to. Undefined when
 * /cluster/status fails (the caller keeps its list). A node still listed but offline, or whose
 * fingerprint cannot be read, keeps its previous entry; a node no longer listed is dropped.
 * The local node is the entered node only when its ip is the entered address (a name is resolved
 * through lookup; a failed or slow lookup means no). Otherwise the host is behind a load balancer:
 * no primaryNode, and every node, the local one included, is a fallback.
 */
export async function learnFallbacks(
  t: PveTransport,
  previous: HostFallback[],
  enteredAddress: string,
  lookup?: (name: string) => Promise<string[]>,
): Promise<Learned | undefined> {
  let status: ClusterEntry[];
  try {
    status = await t.request<ClusterEntry[]>("GET", "/cluster/status");
  } catch {
    return undefined;
  }
  if (!Array.isArray(status)) return undefined;
  const seen = new Set<string>();
  const nodes = status.filter((e): e is ClusterEntry & { name: string } => {
    if (e?.type !== "node" || !isNodeName(e.name) || seen.has(e.name)) return false;
    seen.add(e.name);
    return true;
  });
  const local = nodes.find((n) => n.local);
  let primaryNode: string | undefined;
  if (typeof local?.ip === "string" && local.ip) {
    const ip = normalizeIp(local.ip);
    const ips = await resolveHostIps(enteredAddress, lookup);
    if (ips.some((a) => normalizeIp(a) === ip)) primaryNode = local.name;
  }
  const others = nodes.filter((n) => n.name !== primaryNode).slice(0, MAX_FALLBACKS);
  const old = new Map(previous.map((f) => [f.node, f]));

  const resolved = await Promise.all(
    others.map(async (n): Promise<HostFallback | undefined> => {
      const prev = old.get(n.name);
      if (!n.online) return prev;
      const address = typeof n.ip === "string" && n.ip ? n.ip : prev?.address;
      if (!address) return undefined;
      try {
        const certs = await t.request<CertInfo[]>("GET", `/nodes/${n.name}/certificates/info`);
        const fingerprint = Array.isArray(certs) ? proxyFingerprint(certs) : undefined;
        if (fingerprint) return { node: n.name, address, fingerprint };
      } catch {
        // keep the previous entry
      }
      return prev;
    }),
  );
  const fallbacks = resolved
    .filter((f): f is HostFallback => f !== undefined)
    .sort((a, b) => (a.node < b.node ? -1 : a.node > b.node ? 1 : 0));
  return { ...(primaryNode ? { primaryNode } : {}), fallbacks };
}
