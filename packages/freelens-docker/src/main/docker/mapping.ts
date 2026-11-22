import { toComposeService } from "./compose";

import type Docker from "dockerode";

import type {
  ContainerDetail,
  ContainerStats,
  ContainerSummary,
  MountInfo,
  NetworkAttachment,
  PortMapping,
} from "../../common/types";
import type { ImageDefaults } from "./compose";

const SHORT_ID_LENGTH = 12;

function containerName(names: string[] | undefined, id: string): string {
  const first = names?.[0];
  return first ? first.replace(/^\//, "") : id.slice(0, SHORT_ID_LENGTH);
}

function mapPorts(ports: Docker.Port[] | undefined): PortMapping[] {
  const byKey = new Map<string, PortMapping>();
  for (const p of ports ?? []) {
    const key = `${p.PrivatePort}/${p.Type}/${p.PublicPort ?? ""}`;
    const existing = byKey.get(key);
    const hostIp = p.IP ? p.IP : undefined;
    if (existing) {
      // Same binding published on IPv4 and IPv6: keep the first (IPv4) entry.
      if (existing.hostIp === undefined && hostIp !== undefined) existing.hostIp = hostIp;
      continue;
    }
    const mapping: PortMapping = { containerPort: p.PrivatePort, protocol: p.Type };
    if (hostIp !== undefined) mapping.hostIp = hostIp;
    if (p.PublicPort !== undefined) mapping.hostPort = p.PublicPort;
    byKey.set(key, mapping);
  }
  return [...byKey.values()];
}

export function toSummary(c: Docker.ContainerInfo): ContainerSummary {
  const summary: ContainerSummary = {
    id: c.Id,
    name: containerName(c.Names, c.Id),
    image: c.Image,
    state: c.State,
    status: c.Status,
    ports: mapPorts(c.Ports),
  };
  if (c.HostConfig?.NetworkMode) summary.networkMode = c.HostConfig.NetworkMode;
  return summary;
}

function detailStatus(state: Docker.ContainerInspectInfo["State"]): string {
  return state.Status === "exited" ? `exited (${state.ExitCode})` : state.Status;
}

type Bindings = { [spec: string]: { HostIp?: string; HostPort?: string }[] | null };

/**
 * The live bindings of a running container; a stopped one has none
 * (`NetworkSettings.Ports` is empty), so its configured `HostConfig.PortBindings` are read.
 */
function detailPorts(i: Docker.ContainerInspectInfo): PortMapping[] {
  const live = (i.NetworkSettings?.Ports ?? {}) as Bindings;
  const source = Object.keys(live).length > 0 ? live : ((i.HostConfig?.PortBindings ?? {}) as Bindings);
  const ports: Docker.Port[] = [];
  for (const [spec, bindings] of Object.entries(source)) {
    const [port, type = "tcp"] = spec.split("/");
    if (!bindings || bindings.length === 0) {
      ports.push({ PrivatePort: Number(port), Type: type } as Docker.Port);
      continue;
    }
    for (const b of bindings) {
      // An empty HostPort is a binding Docker has not chosen a port for yet.
      const hostPort = b.HostPort ? Number(b.HostPort) : undefined;
      ports.push({ IP: b.HostIp, PrivatePort: Number(port), PublicPort: hostPort, Type: type } as Docker.Port);
    }
  }
  return mapPorts(ports);
}

function mapNetworks(i: Docker.ContainerInspectInfo): NetworkAttachment[] {
  return Object.entries(i.NetworkSettings?.Networks ?? {}).map(([name, n]) => ({
    name,
    ip: n.IPAddress || undefined,
    gateway: n.Gateway || undefined,
    aliases: n.Aliases ?? [],
  }));
}

function mapMounts(i: Docker.ContainerInspectInfo): MountInfo[] {
  return (i.Mounts ?? []).map((m) => ({
    type: m.Type,
    source: m.Source,
    destination: m.Destination,
    readOnly: !m.RW,
  }));
}

function splitEnv(entry: string): { name: string; value: string } {
  const eq = entry.indexOf("=");
  return eq === -1 ? { name: entry, value: "" } : { name: entry.slice(0, eq), value: entry.slice(eq + 1) };
}

/** `image`: the Config of the container's image, to leave its defaults out of the compose service. */
export function toDetail(i: Docker.ContainerInspectInfo, image?: ImageDefaults): ContainerDetail {
  const entrypoint = i.Config.Entrypoint;
  const lastLog = i.State.Health?.Log?.at(-1);
  const detail: ContainerDetail = {
    id: i.Id,
    name: containerName([i.Name], i.Id),
    image: i.Config.Image,
    state: i.State.Status,
    status: detailStatus(i.State),
    ports: detailPorts(i),
    imageDigest: i.Image,
    command: (i.Config.Cmd ?? []).join(" "),
    entrypoint: Array.isArray(entrypoint) ? entrypoint : entrypoint ? [entrypoint] : [],
    restartPolicy: i.HostConfig?.RestartPolicy?.Name || "no",
    restartCount: i.RestartCount ?? 0,
    labels: i.Config.Labels ?? {},
    networks: mapNetworks(i),
    mounts: mapMounts(i),
    env: (i.Config.Env ?? []).map(splitEnv),
    exposedPorts: Object.keys(i.Config.ExposedPorts ?? {}),
    compose: toComposeService(i, image),
  };
  if (i.HostConfig?.NetworkMode) detail.networkMode = i.HostConfig.NetworkMode;
  if (i.State.Health) {
    detail.health = { status: i.State.Health.Status };
    if (lastLog) detail.health.lastOutput = lastLog.Output;
  }
  return detail;
}

export function toStats(id: string, s: Docker.ContainerStats): ContainerStats {
  const cpu = s.cpu_stats;
  const pre = s.precpu_stats;
  let cpuPercent = 0;
  if (cpu?.cpu_usage && pre?.cpu_usage && cpu.system_cpu_usage != null && pre.system_cpu_usage != null) {
    const cpuDelta = cpu.cpu_usage.total_usage - pre.cpu_usage.total_usage;
    const systemDelta = cpu.system_cpu_usage - pre.system_cpu_usage;
    const cpus = cpu.online_cpus ?? cpu.cpu_usage.percpu_usage?.length ?? 1;
    if (systemDelta > 0 && cpuDelta >= 0) cpuPercent = (cpuDelta / systemDelta) * cpus * 100;
  }
  const mem = s.memory_stats;
  if (mem?.usage == null) return { id, cpuPercent, memBytes: null, memLimit: null };
  const cache = mem.stats?.inactive_file ?? mem.stats?.total_inactive_file ?? mem.stats?.cache ?? 0;
  return { id, cpuPercent, memBytes: Math.max(0, mem.usage - cache), memLimit: mem.limit ?? null };
}

const HEADER_SIZE = 8;

function hasMuxHeader(buf: Buffer): boolean {
  return buf[0] <= 2 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
}

/**
 * Decodes Docker multiplexed log frames (8-byte header: stream, 3 zero bytes,
 * uint32 BE length). An incomplete trailing frame is returned in `rest` to be
 * prepended to the next chunk. A buffer without a valid header (TTY) is plain text.
 */
export function demuxLogFrames(buf: Buffer): { text: string; rest: Buffer } {
  if (buf.length === 0) return { text: "", rest: buf };
  if (buf.length >= 4 && !hasMuxHeader(buf)) return { text: buf.toString("utf8"), rest: Buffer.alloc(0) };
  let offset = 0;
  let text = "";
  while (buf.length - offset >= HEADER_SIZE) {
    const length = buf.readUInt32BE(offset + 4);
    if (buf.length - offset - HEADER_SIZE < length) break;
    text += buf.toString("utf8", offset + HEADER_SIZE, offset + HEADER_SIZE + length);
    offset += HEADER_SIZE + length;
  }
  return { text, rest: buf.subarray(offset) };
}
