export type HostId = string;
export type Transport = "ssh";
/** How the SSH user authenticates: the dedicated key, or a password (also answered to keyboard-interactive). */
export type AuthMethod = "key" | "password";
/** How a host is reached: direct SSH to a user, through the agent container, or the legacy dedicated key. */
export type HostMethod = "direct" | "agent" | "key";
export interface HostConfig {
  id: HostId;
  name: string;
  transport: Transport;
  address: string;
  port: number;
  username: string;
  auth: AuthMethod;
  /** Absent means `"key"` (hosts created before the agent existed). */
  method?: HostMethod;
  /** Command run on the host for each Docker channel; matches DOCKER_COMMAND_PATTERN. */
  dockerCommand: string;
  hostKeyFingerprint: string;
}
export const DEFAULT_DOCKER_COMMAND = "docker system dial-stdio";
/** Port the agent container publishes on the host by default. */
export const DEFAULT_AGENT_PORT = 2222;
/** For hosts whose Docker socket is root-only, with a sudoers rule allowing only this command. */
export const SUDO_DOCKER_COMMAND = "sudo -n docker system dial-stdio";
/** The only commands accepted: optional `sudo -n`, then `docker` bare or by absolute path, then `system dial-stdio`. */
const DOCKER_COMMAND_PATTERN = /^(sudo -n )?(\/[A-Za-z0-9._/-]+\/)?docker system dial-stdio$/;
export function isDockerCommandAllowed(command: string): boolean {
  return DOCKER_COMMAND_PATTERN.test(command);
}
export type HostDraft = Omit<HostConfig, "id" | "hostKeyFingerprint"> & { id?: HostId };
export type HostStatus = "connecting" | "up" | "down";
export interface HostState {
  hostId: HostId;
  status: HostStatus;
  error?: string;
  running: number;
  total: number;
}
export interface PortMapping {
  containerPort: number;
  protocol: string;
  hostIp?: string;
  hostPort?: number;
}
export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: PortMapping[];
  /** `HostConfig.NetworkMode`: `host` publishes nothing, the ports are opened on the host itself. */
  networkMode?: string;
}
export interface ContainerStats {
  id: string;
  cpuPercent: number;
  memBytes: number | null;
  memLimit: number | null;
}
export interface NetworkAttachment {
  name: string;
  ip?: string;
  gateway?: string;
  aliases: string[];
}
export interface MountInfo {
  type: string;
  source: string;
  destination: string;
  readOnly: boolean;
}
/** A value of a compose file: what the YAML of the Compose tab is written from. */
export type ComposeValue = string | number | boolean | ComposeValue[] | { [key: string]: ComposeValue };
/** One compose service reconstructed from `docker inspect`: its key and its settings. */
export interface ComposeService {
  name: string;
  config: { [key: string]: ComposeValue };
}
export interface ContainerDetail extends ContainerSummary {
  imageDigest?: string;
  command: string;
  entrypoint: string[];
  restartPolicy: string;
  restartCount: number;
  health?: { status: string; lastOutput?: string };
  labels: Record<string, string>;
  networks: NetworkAttachment[];
  mounts: MountInfo[];
  env: { name: string; value: string }[];
  /** `Config.ExposedPorts` keys, e.g. `53/udp`. */
  exposedPorts: string[];
  /** The compose service that would create the container, for the Compose tab. */
  compose: ComposeService;
}
export type ContainerAction = "start" | "stop" | "restart";
export interface ConnectionTest {
  ok: boolean;
  fingerprint?: string;
  knownHostsMatch: boolean;
  /**
   * Password auth: the host key is not pinned nor confirmed, so nothing was authenticated. The
   * password is sent once the user confirms `fingerprint` and tests again with it.
   */
  authPending?: boolean;
  dockerVersion?: string;
  error?: string;
}
export interface ExecOptions {
  shell: string;
  user?: string;
  cols: number;
  rows: number;
}

export const IPC = {
  hostsList: "hosts:list",
  hostsStates: "hosts:states",
  hostsSave: "hosts:save",
  hostsDelete: "hosts:delete",
  hostsTest: "hosts:test",
  keyGenerate: "key:generate",
  keyImport: "key:import",
  containersInspect: "containers:inspect",
  containersAction: "containers:action",
  watchSelect: "watch:select",
  watchRefresh: "watch:refresh",
  logsStart: "logs:start",
  logsStop: "logs:stop",
  execStart: "exec:start",
  execInput: "exec:input",
  execResize: "exec:resize",
  execStop: "exec:stop",
  evHostsState: "ev:hosts-state",
  evContainers: "ev:containers",
  evStats: "ev:stats",
  evSessionData: "ev:session-data",
  evSessionEnd: "ev:session-end",
} as const;
