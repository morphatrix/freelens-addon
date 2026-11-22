import type Docker from "dockerode";

import type { ComposeService, ComposeValue } from "../../common/types";

type ComposeMap = { [key: string]: ComposeValue };

interface HealthConfig {
  Test?: string[];
  Interval?: number;
  Timeout?: number;
  Retries?: number;
  StartPeriod?: number;
}

/** The `Config` of `docker image inspect`: what a container inherits unless it overrides it. */
export interface ImageDefaults {
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string | string[] | null;
  Labels?: { [label: string]: string } | null;
  ExposedPorts?: { [portAndProtocol: string]: object } | null;
  Volumes?: { [path: string]: object } | null;
  WorkingDir?: string;
  User?: string;
  Healthcheck?: HealthConfig | null;
  StopSignal?: string;
}

/** Fields read here that @types/dockerode does not declare, or declares as `any`. */
interface InspectExtras {
  Config: { StopSignal?: string; Healthcheck?: HealthConfig };
  HostConfig: {
    PortBindings?: { [spec: string]: { HostIp?: string; HostPort?: string }[] | null } | null;
    Devices?: { PathOnHost: string; PathInContainer: string; CgroupPermissions?: string }[] | null;
    CapAdd?: string[] | null;
    CapDrop?: string[] | null;
    Dns?: string[] | null;
    ExtraHosts?: string[] | null;
    SecurityOpt?: string[] | null;
  };
  NetworkSettings: {
    Networks?: { [name: string]: { Aliases?: string[] | null; IPAMConfig?: { IPv4Address?: string } | null } };
  };
}

const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
const DEFAULT_SHM_SIZE = 64 * 1024 ** 2;
const SHORT_ID_LENGTH = 12;
const ANONYMOUS_VOLUME = /^[0-9a-f]{64}$/;

const nonEmpty = <T>(list: T[] | null | undefined): list is T[] => Array.isArray(list) && list.length > 0;

function asList(v: string | string[] | null | undefined): string[] {
  return Array.isArray(v) ? v : v ? [v] : [];
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** `128m`, `1g`: compose reads k, m and g as binary multiples. */
function composeBytes(n: number): string | number {
  for (const [unit, size] of [
    ["g", 1024 ** 3],
    ["m", 1024 ** 2],
    ["k", 1024],
  ] as const) {
    if (n % size === 0) return `${n / size}${unit}`;
  }
  return n;
}

/** A compose duration (`1m30s`, `500ms`) from nanoseconds. */
export function composeDuration(ns: number): string {
  let ms = Math.round(ns / 1e6);
  let out = "";
  for (const [unit, size] of [
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1000],
  ] as const) {
    if (ms >= size) {
      out += `${Math.floor(ms / size)}${unit}`;
      ms %= size;
    }
  }
  return ms > 0 || out === "" ? `${out}${ms}ms` : out;
}

/** `53/udp` as compose writes it: without `/tcp`. */
function portSpec(spec: string): string {
  return spec.endsWith("/tcp") ? spec.slice(0, -4) : spec;
}

function ports(h: InspectExtras["HostConfig"]): string[] {
  const out: string[] = [];
  for (const [spec, bindings] of Object.entries(h.PortBindings ?? {})) {
    const container = portSpec(spec);
    const seen = new Set<string>();
    for (const b of bindings ?? []) {
      const raw = b.HostIp && b.HostIp !== "0.0.0.0" && b.HostIp !== "::" ? b.HostIp : "";
      // Compose reads an IPv6 address in brackets.
      const ip = raw.includes(":") ? `[${raw}]` : raw;
      const hostPort = b.HostPort ?? "";
      const entry = hostPort ? `${ip ? `${ip}:` : ""}${hostPort}:${container}` : container;
      // A binding on every address is listed for IPv4 and IPv6: once is enough.
      if (seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

function volumes(
  i: Docker.ContainerInspectInfo,
  image: ImageDefaults | undefined,
): { volumes: string[]; tmpfs: string[] } {
  const out: string[] = [];
  const tmpfs = Object.entries(i.HostConfig.Tmpfs ?? {}).map(([dst, opts]) => (opts ? `${dst}:${opts}` : dst));
  for (const m of i.Mounts ?? []) {
    const ro = m.RW ? "" : ":ro";
    if (m.Type === "bind") out.push(`${m.Source}:${m.Destination}${ro}`);
    else if (m.Type === "volume") {
      const anonymous = !m.Name || ANONYMOUS_VOLUME.test(m.Name);
      // An anonymous volume of a VOLUME the image declares is created anyway.
      if (anonymous && image?.Volumes && m.Destination in image.Volumes) continue;
      out.push(anonymous ? `${m.Destination}${ro}` : `${m.Name}:${m.Destination}${ro}`);
    } else if (m.Type === "tmpfs" && !tmpfs.some((t) => t === m.Destination || t.startsWith(`${m.Destination}:`))) {
      tmpfs.push(m.Destination);
    }
  }
  return { volumes: out, tmpfs };
}

function networks(i: Docker.ContainerInspectInfo, x: InspectExtras, name: string): ComposeMap {
  const mode = i.HostConfig.NetworkMode ?? "";
  if (mode === "host" || mode === "none" || mode.startsWith("container:")) return { network_mode: mode };
  const attached = Object.entries(x.NetworkSettings.Networks ?? {});
  if (attached.length === 0 || (attached.length === 1 && attached[0]![0] === "bridge")) return {};
  const project = i.Config.Labels?.[COMPOSE_PROJECT_LABEL];
  const shortId = i.Id.slice(0, SHORT_ID_LENGTH);
  const entries = attached.map(([net, n]): [string, ComposeMap] => {
    // Compose names a network of its project `<project>_<key>`.
    const key = project && net.startsWith(`${project}_`) ? net.slice(project.length + 1) : net;
    const settings: ComposeMap = {};
    // Docker adds the container name and short id itself.
    const aliases = (n.Aliases ?? []).filter((a) => a !== name && a !== shortId);
    if (aliases.length > 0) settings.aliases = aliases;
    if (n.IPAMConfig?.IPv4Address) settings.ipv4_address = n.IPAMConfig.IPv4Address;
    return [key, settings];
  });
  if (entries.every(([, s]) => Object.keys(s).length === 0)) {
    const names = entries.map(([key]) => key);
    // The project's default network is the one compose attaches a service to anyway.
    return names.length === 1 && names[0] === "default" ? {} : { networks: names };
  }
  return { networks: Object.fromEntries(entries) };
}

function healthcheck(h: HealthConfig | undefined, image: ImageDefaults | undefined): ComposeMap | undefined {
  if (!h || !nonEmpty(h.Test)) return undefined;
  if (image?.Healthcheck && JSON.stringify(image.Healthcheck) === JSON.stringify(h)) return undefined;
  if (h.Test[0] === "NONE") return { disable: true };
  const out: ComposeMap = { test: h.Test };
  if (h.Interval) out.interval = composeDuration(h.Interval);
  if (h.Timeout) out.timeout = composeDuration(h.Timeout);
  if (h.Retries) out.retries = h.Retries;
  if (h.StartPeriod) out.start_period = composeDuration(h.StartPeriod);
  return out;
}

function splitEnv(entry: string): [string, string] {
  const eq = entry.indexOf("=");
  return eq === -1 ? [entry, ""] : [entry.slice(0, eq), entry.slice(eq + 1)];
}

/**
 * The compose service that would create this container, keeping only what differs from the
 * defaults of Docker and of the image. Without `image` (its inspect failed), every setting the
 * image may have provided is kept. Environment values are included: the renderer masks them.
 */
export function toComposeService(i: Docker.ContainerInspectInfo, image?: ImageDefaults): ComposeService {
  const x = i as unknown as InspectExtras;
  const c = i.Config;
  const h = i.HostConfig;
  const containerName = i.Name.replace(/^\//, "");
  const labels = c.Labels ?? {};
  const config: ComposeMap = { image: c.Image, container_name: containerName };
  const set = (key: string, value: ComposeValue | undefined | null | false | "") => {
    if (value === undefined || value === null || value === false || value === "") return;
    if (Array.isArray(value) && value.length === 0) return;
    if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) return;
    config[key] = value;
  };

  const restart = h.RestartPolicy?.Name;
  if (restart && restart !== "no") {
    const max = h.RestartPolicy?.MaximumRetryCount ?? 0;
    set("restart", restart === "on-failure" && max > 0 ? `on-failure:${max}` : restart);
  }

  if (c.User !== (image?.User ?? "")) set("user", c.User);
  const imageWorkingDir = image?.WorkingDir || "/";
  if ((c.WorkingDir || "/") !== imageWorkingDir) set("working_dir", c.WorkingDir || "/");
  const hostMode = h.NetworkMode === "host";
  if (!hostMode && c.Hostname && !i.Id.startsWith(c.Hostname)) set("hostname", c.Hostname);

  const entrypoint = asList(c.Entrypoint);
  if (!image || !sameList(entrypoint, asList(image.Entrypoint))) set("entrypoint", entrypoint);
  const command = c.Cmd ?? [];
  if (!image || !sameList(command, image.Cmd ?? [])) set("command", command);

  const imageEnv = new Set(image?.Env ?? []);
  set("environment", Object.fromEntries((c.Env ?? []).filter((e) => !imageEnv.has(e)).map(splitEnv)));

  if (!hostMode) {
    const published = ports(x.HostConfig);
    set("ports", published);
    const bound = new Set(Object.keys(x.HostConfig.PortBindings ?? {}));
    const exposed = Object.keys(c.ExposedPorts ?? {}).filter(
      (p) => !bound.has(p) && !(p in (image?.ExposedPorts ?? {})),
    );
    set("expose", exposed.map(portSpec));
  }

  const { volumes: vols, tmpfs } = volumes(i, image);
  set("volumes", vols);
  set("tmpfs", tmpfs);

  Object.assign(config, networks(i, x, containerName));
  set("extra_hosts", x.HostConfig.ExtraHosts);
  set("dns", x.HostConfig.Dns);

  const imageLabels = image?.Labels ?? {};
  set(
    "labels",
    Object.fromEntries(
      Object.entries(labels).filter(([k, v]) => !k.startsWith("com.docker.compose.") && imageLabels[k] !== v),
    ),
  );

  set("privileged", h.Privileged === true);
  set("cap_add", x.HostConfig.CapAdd);
  set("cap_drop", x.HostConfig.CapDrop);
  set(
    "devices",
    (x.HostConfig.Devices ?? []).map(
      (d) =>
        `${d.PathOnHost}:${d.PathInContainer}${d.CgroupPermissions && d.CgroupPermissions !== "rwm" ? `:${d.CgroupPermissions}` : ""}`,
    ),
  );
  set(
    "ulimits",
    Object.fromEntries(
      (h.Ulimits ?? []).map((u) => [u.Name, u.Soft === u.Hard ? u.Soft : { soft: u.Soft, hard: u.Hard }]),
    ),
  );
  set("sysctls", h.Sysctls);
  if (h.ShmSize && h.ShmSize !== DEFAULT_SHM_SIZE) set("shm_size", composeBytes(h.ShmSize));
  if (h.Memory) set("mem_limit", composeBytes(h.Memory));
  if (h.NanoCpus) set("cpus", h.NanoCpus / 1e9);

  const log = h.LogConfig;
  if (log) {
    const logging: ComposeMap = {};
    if (log.Type && log.Type !== "json-file") logging.driver = log.Type;
    const options = (log.Config ?? {}) as { [key: string]: string };
    if (Object.keys(options).length > 0) logging.options = options;
    set("logging", logging);
  }

  set("healthcheck", healthcheck(x.Config.Healthcheck, image));
  const stopSignal = x.Config.StopSignal;
  if (stopSignal && stopSignal !== image?.StopSignal) set("stop_signal", stopSignal);
  set("init", h.Init === true);
  set("tty", c.Tty === true);
  set("stdin_open", c.OpenStdin === true);
  set("security_opt", x.HostConfig.SecurityOpt);
  set("pid", h.PidMode);
  if (h.IpcMode && h.IpcMode !== "private" && h.IpcMode !== "shareable") set("ipc", h.IpcMode);

  return { name: labels[COMPOSE_SERVICE_LABEL] || containerName, config };
}
