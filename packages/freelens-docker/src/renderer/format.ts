import type { ContainerDetail, ContainerSummary, HostStatus, PortMapping } from "../common/types";

export function formatMemory(bytes: number | null): string {
  if (bytes === null) return "n/a";
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

/** `8080->80/tcp`, once per mapping although Docker lists it for IPv4 and IPv6. */
export function formatPorts(ports: PortMapping[]): string {
  const out = ports.map((p) =>
    p.hostPort ? `${p.hostPort}->${p.containerPort}/${p.protocol}` : `${p.containerPort}/${p.protocol}`,
  );
  return [...new Set(out)].join(", ");
}

/**
 * The Ports column. A host-network container publishes nothing: its ports are opened on the
 * host itself, so it reads `host`, followed by its exposed ports when known (the list has none).
 */
export function portsCell(c: Pick<ContainerSummary, "ports" | "networkMode"> & { exposedPorts?: string[] }): string {
  if (c.networkMode !== "host") return formatPorts(c.ports);
  return c.exposedPorts?.length ? `host ${c.exposedPorts.join(", ")}` : "host";
}

export interface PortRow {
  container: string;
  host: string;
  note?: string;
}

/** Rows of the Ports tab: published bindings, then exposed ports that are not published. */
export function portRows(d: Pick<ContainerDetail, "ports" | "networkMode" | "exposedPorts">): PortRow[] {
  if (d.networkMode === "host") return d.exposedPorts.map((p) => ({ container: p, host: p.split("/")[0]! }));
  const rows: PortRow[] = [];
  const unpublished = new Set<string>();
  for (const p of d.ports) {
    const spec = `${p.containerPort}/${p.protocol}`;
    if (p.hostPort) rows.push({ container: spec, host: `${p.hostIp ?? "0.0.0.0"}:${p.hostPort}` });
    else unpublished.add(spec);
  }
  const published = new Set(rows.map((r) => r.container));
  for (const spec of d.exposedPorts) if (!published.has(spec)) unpublished.add(spec);
  for (const spec of unpublished) rows.push({ container: spec, host: "", note: "non publié" });
  return rows;
}

/** Docker's status reads `Up 2 hours (healthy)` for a running container. */
export function uptimeOf(c: Pick<ContainerSummary, "state" | "status">): string {
  if (c.state !== "running") return "";
  const m = /^Up (.+?)(?: \(.*\))?$/.exec(c.status);
  return m?.[1] ?? "";
}

export function stateColor(state: string): string {
  if (state === "running") return "var(--colorSuccess)";
  if (state === "exited" || state === "dead") return "var(--colorError)";
  return "var(--colorWarning)";
}

export function hostStatusColor(status: HostStatus | undefined): string {
  if (status === "up") return "var(--colorSuccess)";
  if (status === "down") return "var(--colorError)";
  return "var(--colorWarning)";
}

/** Electron prefixes a rejected invoke with the channel; the user sees main's message only. */
export function errorMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "");
}
