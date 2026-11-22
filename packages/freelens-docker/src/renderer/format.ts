import type { ContainerSummary, HostStatus, PortMapping } from "../common/types";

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
