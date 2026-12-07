export const DEFAULT_VC_PORT = 443;

/**
 * Message of the login block put on a host when its persisted block state cannot be read: the password may already
 * have been refused, so it is handled like a refused one (no automatic login, confirmation before resending).
 */
export const AUTH_STATE_UNREADABLE = "etat de blocage illisible";

export interface HostConfig {
  id: string;
  name: string;
  address: string;
  port: number;
  username: string;
  tlsFingerprint?: string;
  /** PEM of the VMCA, when the user chose to trust it for this vCenter. */
  extraCa?: string;
}

export type HostDraft = Omit<HostConfig, "id"> & { id?: string; password?: string };

export interface HostState {
  hostId: string;
  status: "connecting" | "up" | "down" | "auth";
  error?: string;
  version?: string;
  build?: string;
  apiVersion?: string;
}

export type VsKind =
  | "datacenter"
  | "folder"
  | "cluster"
  | "computeResource"
  | "host"
  | "resourcePool"
  | "vapp"
  | "vm"
  | "datastore"
  | "network";

export interface VsObject {
  id: string;
  kind: VsKind;
  name: string;
  parent?: string;
  resourcePool?: string;
  host?: string;
  powerState?: "poweredOn" | "poweredOff" | "suspended";
  connectionState?: string;
  maintenance?: boolean;
  template?: boolean;
  cpuUsageMhz?: number;
  cpuCount?: number;
  cpuMhzTotal?: number;
  memUsedMiB?: number;
  memTotalMiB?: number;
  storageUsed?: number;
  storageTotal?: number;
  uptimeSec?: number;
  guestOs?: string;
  toolsStatus?: string;
  ip?: string;
  dsType?: string;
  accessible?: boolean;
  netKind?: "standard" | "distributed";
  /** vCenter overall status of a host or datastore: gray, green, yellow or red. */
  overallStatus?: string;
}

export interface TreeNode {
  id: string;
  kind: VsKind | "storageGroup" | "networkGroup";
  name: string;
  children: TreeNode[];
}

export interface VsTask {
  key: string;
  descriptionId: string;
  entityId?: string;
  entityName?: string;
  user?: string;
  state: "queued" | "running" | "success" | "error";
  progress?: number;
  error?: string;
  queued: string;
  started?: string;
  completed?: string;
}

export interface VsEvent {
  key: number;
  created: string;
  user?: string;
  message: string;
  entityId?: string;
  kind: "info" | "warning" | "error";
}

export type VmAction = "powerOn" | "powerOff" | "suspend" | "reset" | "shutdownGuest" | "rebootGuest";
export type HostAction = "enterMaintenance" | "exitMaintenance";

/** Actions the UI confirms before running: every one except the non-destructive powerOn and exitMaintenance. */
export const CONFIRM_ACTIONS: ReadonlySet<VmAction | HostAction> = new Set<VmAction | HostAction>([
  "powerOff",
  "suspend",
  "reset",
  "shutdownGuest",
  "rebootGuest",
  "enterMaintenance",
]);

/** vCenter privilege checked before offering an action. */
export const ACTION_PRIVILEGE: Record<VmAction | HostAction, string> = {
  powerOn: "VirtualMachine.Interact.PowerOn",
  powerOff: "VirtualMachine.Interact.PowerOff",
  shutdownGuest: "VirtualMachine.Interact.PowerOff",
  suspend: "VirtualMachine.Interact.Suspend",
  reset: "VirtualMachine.Interact.Reset",
  rebootGuest: "VirtualMachine.Interact.Reset",
  enterMaintenance: "Host.Config.Maintenance",
  exitMaintenance: "Host.Config.Maintenance",
};

/** vCenter privilege checked before offering the console of a VM. */
export const CONSOLE_PRIVILEGE = "VirtualMachine.Interact.ConsoleInteract";

/** vCenter privileges checked on the VM before offering the snapshot actions. */
export const SNAPSHOT_PRIVILEGE = {
  create: "VirtualMachine.State.CreateSnapshot",
  revert: "VirtualMachine.State.RevertToSnapshot",
  rename: "VirtualMachine.State.RenameSnapshot",
  remove: "VirtualMachine.State.RemoveSnapshot",
} as const;

/** vCenter privileges checked on the datastore before offering browsing and file actions. */
export const DS_PRIVILEGE = {
  browse: "Datastore.Browse",
  fileManagement: "Datastore.FileManagement",
} as const;

/** vCenter privilege checked on the root folder before offering the role actions. */
export const ROLE_PRIVILEGE = "Authorization.ModifyRoles";

/** vCenter privilege checked on an object before offering to add, change or remove its permissions. */
export const PERMISSION_PRIVILEGE = "Authorization.ModifyPermissions";

/** A permission: who (principal, user or group) holds which role on an object, and whether it flows down to the children. */
export interface VsPermission {
  entity: string;
  entityName: string;
  principal: string;
  group: boolean;
  roleId: number;
  propagate: boolean;
  /** Set by permissionsOf: the permission comes from a parent of the requested object. */
  inherited?: boolean;
}

/** vCenter privileges checked on the object of an alarm before offering to acknowledge it or reset it to green. */
export const ALARM_PRIVILEGE = {
  acknowledge: "Alarm.Acknowledge",
  setStatus: "Alarm.SetStatus",
} as const;

/** A triggered alarm (not green) on an object of the vCenter. */
export interface VsAlarm {
  key: string;
  alarm: string;
  alarmName: string;
  entity: string;
  entityName: string;
  status: "red" | "yellow" | "gray";
  time: string;
  acknowledged: boolean;
}

/** A license of the vCenter; only the last 5 characters of its key ever leave main. */
export interface VsLicense {
  name: string;
  edition: string;
  keyTail: string;
  total: number;
  used?: number;
  costUnit?: string;
  /** ISO date of the property expirationDate, when the license has one. */
  expires?: string;
}

/** An evaluation licence: editionKey eval, or no count at all and an evaluation name. */
export const isEvalLicense = (l: Pick<VsLicense, "edition" | "name" | "total">): boolean =>
  l.edition.toLowerCase() === "eval" || (l.total === 0 && /eval/i.test(l.name));

export interface VsLicenses {
  licenses: VsLicense[];
  /** Hours left of the evaluation period, when the vCenter is in evaluation. */
  evaluationHours?: number;
}

/** Privileges that vCenter adds to every role. */
export const ALWAYS_PRIVILEGES = ["System.Anonymous", "System.Read", "System.View"] as const;

/** A vCenter role; system roles (negative id or flagged) are read-only. */
export interface VsRole {
  id: number;
  name: string;
  summary: string;
  system: boolean;
  privileges: string[];
}

/** One entry of the vCenter privilege catalog; group is the privilege group name, or the prefix before the first dot. */
export interface VsPrivilege {
  id: string;
  group: string;
  name: string;
}

/** vCenter privilege checked on the host before offering the standard port group actions. */
export const NET_PRIVILEGE = "Host.Config.Network";

/** Standard networking of an ESXi host. */
export interface HostNetwork {
  vswitches: { name: string; mtu?: number; pnics: string[]; portgroups: string[] }[];
  /** vlanId 4095 is the trunk (all VLANs); usedBy lists the VMkernel NICs and the VMs of the host on the group. */
  portgroups: { name: string; vswitch: string; vlanId: number; usedBy: string[] }[];
  pnics: { device: string; mac: string; speedMb?: number }[];
  vmknics: { device: string; portgroup: string; ip?: string; mac: string }[];
}

/** What a Network or a distributed portgroup shows: where it is, and its VMs. */
export interface DvsInfo {
  distributed: boolean;
  /** VLAN as text: an id, a range list for a trunk, "PVLAN n" ; absent for a standard network. */
  vlan?: string;
  switchName?: string;
  switchUuid?: string;
  maxMtu?: number;
  /** The portgroup carries the uplinks of the switch: it is not offered to VMs. */
  uplink?: boolean;
  vms: string[];
}

/** vCenter privileges checked on the VM before offering the lifecycle actions. */
export const VM_PRIVILEGE = {
  delete: "VirtualMachine.Inventory.Delete",
  rename: "VirtualMachine.Config.Rename",
  notes: "VirtualMachine.Config.Annotation",
  markAsTemplate: "VirtualMachine.Provisioning.MarkAsTemplate",
  markAsVm: "VirtualMachine.Provisioning.MarkAsVM",
  cpu: "VirtualMachine.Config.CPUCount",
  memory: "VirtualMachine.Config.Memory",
  diskExtend: "VirtualMachine.Config.DiskExtend",
  diskAdd: "VirtualMachine.Config.AddNewDisk",
  diskRemove: "VirtualMachine.Config.RemoveDisk",
  deviceAddRemove: "VirtualMachine.Config.AddRemoveDevice",
  deviceEdit: "VirtualMachine.Config.EditDevice",
  setCdMedia: "VirtualMachine.Interact.SetCDMedia",
  clone: "VirtualMachine.Provisioning.Clone",
  deployTemplate: "VirtualMachine.Provisioning.DeployTemplate",
  hotMigrate: "Resource.HotMigrate",
  coldMigrate: "Resource.ColdMigrate",
  create: "VirtualMachine.Inventory.Create",
} as const;

/** Closed list of guest operating systems offered when creating a VM: vSphere guestId and French label. */
export const GUEST_OS = [
  { id: "debian12_64Guest", label: "Debian 12" },
  { id: "debian11_64Guest", label: "Debian 11" },
  { id: "ubuntu64Guest", label: "Ubuntu (64 bits)" },
  { id: "rhel9_64Guest", label: "Red Hat Enterprise Linux 9" },
  { id: "rhel8_64Guest", label: "Red Hat Enterprise Linux 8" },
  { id: "centos9_64Guest", label: "CentOS 9" },
  { id: "other5xLinux64Guest", label: "Autre Linux 5.x ou ultérieur (64 bits)" },
  { id: "windows2022srvNext_64Guest", label: "Windows Server 2025" },
  { id: "windows2019srvNext_64Guest", label: "Windows Server 2022" },
  { id: "windows2019srv_64Guest", label: "Windows Server 2019" },
  { id: "windows9_64Guest", label: "Windows 10 (64 bits)" },
  { id: "otherGuest64", label: "Autre système (64 bits)" },
] as const;

/** Datastores and networks a host sees, as MoRef ids: what the creation wizard offers after the host is chosen. */
export interface HostVisible {
  datastores: string[];
  networks: string[];
}

/** Creation of a VM in a datacenter: placement chosen in its inventory, hardware limited to one disk, one optional NIC and a CD. */
export interface VmCreateRequest {
  name: string;
  guestId: string;
  hostRef: string;
  datastoreRef: string;
  cpus: number;
  coresPerSocket: number;
  memoryMB: number;
  diskGB: number;
  networkRef?: string;
  iso?: string;
}

/** Clone request: placement chosen in the inventory of the datacenter; without hostRef and datastoreRef the source placement is kept. */
export interface VmCloneRequest {
  name: string;
  hostRef?: string;
  datastoreRef?: string;
  powerOn: boolean;
  asTemplate: boolean;
}
/** Migration request: at least one of the two, different from the current placement. */
export interface VmMigrateRequest {
  hostRef?: string;
  datastoreRef?: string;
}

/** Network a virtual NIC is attached to; ref is the network MoRef (standard) or the portgroup key (dvs). */
export interface VmNicNetwork {
  kind: "standard" | "dvs";
  ref: string;
  name: string;
}
export interface VmDisk {
  key: number;
  label: string;
  capacityKB: number;
  fileName: string;
  controllerKey: number;
  unitNumber: number;
  /** The backing has a parent: a snapshot chain, vCenter refuses to extend such a disk. */
  hasSnapshots: boolean;
}
export interface VmNic {
  key: number;
  label: string;
  network: VmNicNetwork;
  connected: boolean;
}
export interface VmCdrom {
  key: number;
  label: string;
  /** Datastore path of the mounted ISO, absent when empty or backed by a device. */
  iso?: string;
  connected: boolean;
}
/** Question the VM waits an answer for (runtime.question), such as a locked CD door. */
export interface VmQuestion {
  id: string;
  text: string;
  choices: string[];
}
/** Editable hardware of a VM, read from vCenter. */
export interface VmHardware {
  poweredOn: boolean;
  template: boolean;
  numCPU: number;
  coresPerSocket: number;
  memoryMB: number;
  cpuHotAdd: boolean;
  memoryHotAdd: boolean;
  disks: VmDisk[];
  nics: VmNic[];
  cdroms: VmCdrom[];
  /** Pending VM question; absent when none. */
  question?: VmQuestion;
}

/** One hardware change, validated again in main; device keys are re-checked against the VM. */
export type VmChange =
  | { kind: "cpu"; numCPU: number; coresPerSocket: number }
  | { kind: "memory"; memoryMB: number }
  | { kind: "diskGrow"; key: number; capacityGB: number }
  | { kind: "diskAdd"; capacityGB: number }
  | { kind: "diskRemove"; key: number; deleteFile: boolean }
  | { kind: "nicAdd"; network: string }
  | { kind: "nicNetwork"; key: number; network: string }
  | { kind: "nicRemove"; key: number }
  | { kind: "cdIso"; key: number; iso: string }
  | { kind: "cdEject"; key: number };

export type DsEntryKind = "folder" | "file" | "iso" | "vmdk" | "vmx" | "other";

/** One entry of a datastore folder; path is relative to the datastore root, without the [name] prefix. */
export interface DsEntry {
  name: string;
  path: string;
  kind: DsEntryKind;
  size?: number;
  modified?: string;
}

/** One level of a datastore folder, at most 2000 entries; truncated when vCenter returned more. */
export interface DsListing {
  entries: DsEntry[];
  truncated: boolean;
}

/** What dsUpload and dsDownload return once the transfer runs. */
export interface TransferStart {
  id: string;
  name: string;
}

/** dsUpload when the chosen file already exists in the folder: the renderer confirms, then sends the token back. */
export interface UploadConflict {
  exists: string;
  token: string;
}

export type TransferState = "running" | "done" | "error" | "cancelled";

/** Progress of a datastore upload or download, sent only to the view that started it; total is 0 when unknown. */
export interface TransferEvent {
  id: string;
  /** Base name of the file: the remote one for a download, the local one for an upload. */
  name: string;
  done: number;
  total: number;
  state: TransferState;
  error?: string;
}

/** A snapshot of a VM; id is the snapshot MoRef (snapshot-N). */
export interface VsSnapshot {
  id: string;
  name: string;
  description: string;
  createTime: string;
  state: string;
  quiesced: boolean;
  /** The memory was captured: the VM was powered on and the snapshot has state poweredOn. */
  memory: boolean;
  children: VsSnapshot[];
}

export interface SnapshotInfo {
  /** MoRef of the current snapshot, if any. */
  current?: string;
  roots: VsSnapshot[];
  consolidationNeeded: boolean;
}

/** Why main ends the consoles of a host when it is deleted or its session replaced; the renderer closes their tabs. */
export const CONSOLE_HOST_CHANGED = "hote supprime ou modifie";

/** Why main ends the panel consoles of a VM that is detached into its own window; the renderer closes their tabs. */
export const CONSOLE_DETACHED = "console detachee";

/** Start of main's error when the ESXi answers the WebSocket upgrade with an HTTP status; the status follows. */
export const CONSOLE_REFUSED_PREFIX = "console refusee par l ESXi";

/** MoRef to privilege id to granted. */
export type Privileges = Record<string, Record<string, boolean>>;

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
  build?: string;
  apiVersion?: string;
  tls?: TlsProbe;
  error?: string;
  authRefused?: boolean;
}

export const IPC = {
  hostsList: "hosts:list",
  hostsStates: "hosts:states",
  hostsSave: "hosts:save",
  hostsDelete: "hosts:delete",
  hostsTest: "hosts:test",
  hostsUnblock: "hosts:unblock",
  watchSelect: "watch:select",
  watchRefresh: "watch:refresh",
  vmSearch: "vm:search",
  hostsTrustVmca: "hosts:trust-vmca",
  vmAction: "vm:action",
  hostAction: "host:action",
  snapshotList: "snapshot:list",
  snapshotCreate: "snapshot:create",
  snapshotRevert: "snapshot:revert",
  snapshotRename: "snapshot:rename",
  snapshotRemove: "snapshot:remove",
  snapshotRemoveAll: "snapshot:remove-all",
  snapshotConsolidate: "vm:consolidate",
  vmDelete: "vm:delete",
  vmRename: "vm:rename",
  vmNotesGet: "vm:notes-get",
  vmNotesSet: "vm:notes-set",
  vmMarkTemplate: "vm:mark-template",
  vmMarkVm: "vm:mark-vm",
  vmHardware: "vm:hardware",
  vmReconfigure: "vm:reconfigure",
  vmClone: "vm:clone",
  vmMigrate: "vm:migrate",
  vmCreate: "vm:create",
  dsBrowse: "ds:browse",
  dsMkdir: "ds:mkdir",
  dsDelete: "ds:delete",
  dsUpload: "ds:upload",
  dsUploadConfirm: "ds:upload-confirm",
  dsUploadDiscard: "ds:upload-discard",
  dsDownload: "ds:download",
  transferCancel: "transfer:cancel",
  hostNetwork: "net:host",
  portgroupAdd: "net:pg-add",
  portgroupUpdate: "net:pg-update",
  portgroupRemove: "net:pg-remove",
  dvsInfo: "net:dvs-info",
  adminRoot: "admin:root",
  rolesList: "admin:roles-list",
  privilegeCatalog: "admin:privilege-catalog",
  roleCreate: "admin:role-create",
  roleUpdate: "admin:role-update",
  roleRemove: "admin:role-remove",
  permissionsAll: "admin:permissions-all",
  permissionsOf: "admin:permissions-of",
  permissionSet: "admin:permission-set",
  permissionRemove: "admin:permission-remove",
  alarmsTriggered: "admin:alarms-triggered",
  alarmAcknowledge: "admin:alarm-acknowledge",
  alarmReset: "admin:alarm-reset",
  licensesList: "admin:licenses-list",
  healthRoot: "admin:health-root",
  hostVisible: "host:visible",
  privileges: "privileges:get",
  taskInfo: "task:info",
  events: "events:list",
  consoleStart: "console:start",
  consoleSend: "console:send",
  consoleStop: "console:stop",
  consoleWindow: "console:window",
  consoleDetach: "console:detach",
  evHostsState: "ev:hosts-state",
  evInventory: "ev:inventory",
  evTasks: "ev:tasks",
  evTransfer: "ev:transfer",
  evConsoleBinary: "ev:console-binary",
  evConsoleEnd: "ev:console-end",
} as const;
