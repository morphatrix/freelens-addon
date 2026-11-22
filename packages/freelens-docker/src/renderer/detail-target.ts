import type { ContainerSummary, HostId } from "../common/types";

export type TabId = "summary" | "compose" | "ports" | "networks" | "storage" | "env" | "logs";

/**
 * The container the detail drawer shows. `tab` is a tab asked for; `nonce` changes with each
 * request, so that asking again for the same tab switches back to it.
 */
export interface DetailTarget {
  hostId: HostId;
  container: ContainerSummary;
  tab?: TabId;
  nonce: number;
}

const same = (t: DetailTarget | null, hostId: HostId, container: ContainerSummary) =>
  t !== null && t.hostId === hostId && t.container.id === container.id;

/** A row click: the container already open stays as it is, its tab and log stream included. */
export function openDetail(current: DetailTarget | null, hostId: HostId, container: ContainerSummary): DetailTarget {
  if (current && same(current, hostId, container)) return current;
  return { hostId, container, nonce: 0 };
}

/** The Logs icon: switches to the Logs tab, also on the container already open. */
export function openLogs(current: DetailTarget | null, hostId: HostId, container: ContainerSummary): DetailTarget {
  const base = current && same(current, hostId, container) ? current : { hostId, container };
  return { ...base, tab: "logs", nonce: (current?.nonce ?? 0) + 1 };
}
