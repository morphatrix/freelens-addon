export const DEFAULT_PVE_PORT = 8006;

/** Another node of the same cluster, learned from the entered node, always pinned on its fingerprint. */
export interface HostFallback {
  node: string;
  address: string;
  fingerprint: string;
}

export interface HostConfig {
  id: string;
  name: string;
  address: string;
  port: number;
  tokenId: string;
  tlsFingerprint?: string;
  fallbacks?: HostFallback[];
  /** Cluster node name of the entered address. */
  primaryNode?: string;
}

export type HostDraft = Omit<HostConfig, "id"> & { id?: string; tokenSecret?: string };

export interface HostState {
  hostId: string;
  status: "connecting" | "up" | "down";
  error?: string;
  version?: string;
  /** Name of the fallback node serving the host, when one is active. */
  via?: string;
  /** Certificate changes seen on the host's other nodes while it is up, in French (e.g. "pve2 : certificat change"). */
  warning?: string;
}

export type ResourceType = "node" | "qemu" | "lxc" | "storage";

export interface PveResource {
  id: string;
  type: ResourceType;
  node: string;
  name: string;
  status: string;
  vmid?: number;
  template?: boolean;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  uptime?: number;
  netin?: number;
  netout?: number;
  tags?: string[];
  storage?: string;
  content?: string;
}

export interface PveTask {
  upid: string;
  node: string;
  type: string;
  id: string;
  user: string;
  status?: string;
  starttime: number;
  endtime?: number;
}

export interface TaskStatus {
  status: "running" | "stopped";
  exitstatus?: string;
}

export interface TaskLogLine {
  n: number;
  t: string;
}

export type GuestAction = "start" | "shutdown" | "stop" | "reboot" | "suspend" | "resume";

export const DESTRUCTIVE_ACTIONS: ReadonlySet<GuestAction> = new Set<GuestAction>([
  "stop",
  "reboot",
  "shutdown",
  "suspend",
]);

export interface TlsProbe {
  trusted: boolean;
  fingerprint: string;
  subject: string;
  issuer: string;
  validTo: string;
  error?: string;
}

export interface ConnectionTest {
  ok: boolean;
  version?: string;
  tls?: TlsProbe;
  error?: string;
}

export type VncKind = "qemu" | "lxc";

export interface VncStart {
  password: string;
}

export interface Snapshot {
  name: string;
  description: string;
  snaptime?: number;
  parent?: string;
  vmstate: boolean;
  current: boolean;
}

export type BackupMode = "snapshot" | "suspend" | "stop";
export type BackupCompress = "zstd" | "lzo" | "gzip" | "0";

export interface BackupStorage {
  storage: string;
  avail?: number;
  total?: number;
}

export interface BackupEntry {
  volid: string;
  storage: string;
  vmid?: number;
  kind?: "qemu" | "lxc";
  ctime?: number;
  size?: number;
  notes?: string;
  protected: boolean;
}

export interface BackupNowOptions {
  storage: string;
  mode: BackupMode;
  compress: BackupCompress;
  notes?: string;
}

export interface RestoreOptions {
  vmid: number;
  storage?: string;
  force: boolean;
  start: boolean;
}

export type Retention = Partial<
  Record<"keep-last" | "keep-hourly" | "keep-daily" | "keep-weekly" | "keep-monthly" | "keep-yearly", number>
>;

export interface BackupJob {
  id: string;
  enabled: boolean;
  schedule: string;
  storage: string;
  all: boolean;
  vmids: number[];
  mode: BackupMode;
  /** Absent when PVE reports none or a value this extension does not know: the job is then not editable. */
  compress?: BackupCompress;
  comment?: string;
  retention: Retention;
  /** Retention keep-all=1 (keep every backup). */
  keepAll?: boolean;
  /** Guests excluded from an all-guests job. */
  exclude?: number[];
  /** Why the job cannot be edited without losing information (keep-all, unknown retention key, compression). */
  unsupported?: string;
  nextRun?: number;
}

export type BackupJobDraft = Omit<BackupJob, "id" | "nextRun" | "compress" | "keepAll" | "exclude" | "unsupported"> & {
  id?: string;
  compress: BackupCompress;
};

export interface ConfigEntry {
  key: string;
  value?: string;
  pending?: string;
  delete: boolean;
}

export interface GuestConfig {
  digest: string;
  entries: ConfigEntry[];
}

export interface DiskInfo {
  key: string;
  storage: string;
  volume: string;
  size?: string;
  cdrom: boolean;
  media?: string;
  options: Record<string, string>;
}

export interface NetInfo {
  key: string;
  model?: string;
  mac?: string;
  bridge?: string;
  tag?: number;
  firewall: boolean;
  options: Record<string, string>;
}

export interface NodeCaps {
  bridges: string[];
  storages: { storage: string; content: string[]; avail?: number }[];
  isos: string[];
  templates: string[];
  cpuModels: string[];
  machines: string[];
  clusterNodes: string[];
}

export interface VmDraft {
  vmid: number;
  name: string;
  ostype: string;
  iso?: string;
  disk: { storage: string; gib: number };
  cores: number;
  sockets: number;
  cpu: string;
  memory: number;
  balloon?: number;
  bridge: string;
  vlan?: number;
  machine?: string;
  bios?: string;
  scsihw: string;
  agent: boolean;
  start: boolean;
}

export interface CtDraft {
  vmid: number;
  hostname: string;
  template: string;
  rootfs: { storage: string; gib: number };
  cores: number;
  memory: number;
  swap: number;
  bridge: string;
  vlan?: number;
  /** "dhcp" or an IPv4 CIDR. */
  ip: "dhcp" | string;
  gw?: string;
  unprivileged: boolean;
  nesting: boolean;
  /** Root password: sent once to PVE, never stored, logged or returned. */
  password?: string;
  sshKeys?: string;
  start: boolean;
}

export interface CloneDraft {
  newid: number;
  name: string;
  full: boolean;
  storage?: string;
  target?: string;
}

/** Why main ends the VNC consoles of a guest that is detached into its own window; the renderer closes their tabs. */
export const CONSOLE_DETACHED = "console detachee";

export const IPC = {
  hostsList: "hosts:list",
  hostsStates: "hosts:states",
  hostsSave: "hosts:save",
  hostsDelete: "hosts:delete",
  hostsTest: "hosts:test",
  watchSelect: "watch:select",
  watchRefresh: "watch:refresh",
  vmSearch: "vm:search",
  guestAction: "guest:action",
  guestConfig: "guest:config",
  guestConfigSet: "guest:config-set",
  diskResize: "disk:resize",
  nodeCaps: "node:caps",
  snapshotList: "snapshot:list",
  snapshotCreate: "snapshot:create",
  snapshotRollback: "snapshot:rollback",
  snapshotDelete: "snapshot:delete",
  backupStorages: "backup:storages",
  backupList: "backup:list",
  backupNow: "backup:now",
  backupDelete: "backup:delete",
  backupRestore: "backup:restore",
  nextVmid: "cluster:nextid",
  vmCreate: "vm:create",
  ctCreate: "ct:create",
  guestClone: "guest:clone",
  guestTemplate: "guest:template",
  guestDestroy: "guest:destroy",
  guestMigrate: "guest:migrate",
  jobsList: "jobs:list",
  jobSave: "jobs:save",
  jobDelete: "jobs:delete",
  taskStatus: "task:status",
  taskLog: "task:log",
  consoleTermStart: "console:term-start",
  consoleVncStart: "console:vnc-start",
  consoleInput: "console:input",
  consoleResize: "console:resize",
  consoleSend: "console:send",
  consoleStop: "console:stop",
  consoleDetach: "console:detach",
  evHostsState: "ev:hosts-state",
  evResources: "ev:resources",
  evTasks: "ev:tasks",
  evConsoleData: "ev:console-data",
  evConsoleBinary: "ev:console-binary",
  evConsoleEnd: "ev:console-end",
} as const;
