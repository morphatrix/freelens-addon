import { isNoteText, isStorageName } from "./validate";

type GuestType = "qemu" | "lxc";

export interface ConfigKeySpec {
  pattern: RegExp;
  valid: (v: string) => boolean;
}

type Check = (v: string) => boolean;

const INT = /^(0|[1-9]\d*)$/;
const DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/;
const int =
  (min: number, max: number): Check =>
  (v) =>
    INT.test(v) && Number(v) >= min && Number(v) <= max;
const decimal =
  (min: number, max: number): Check =>
  (v) =>
    DECIMAL.test(v) && Number(v) >= min && Number(v) <= max;
const re =
  (r: RegExp): Check =>
  (v) =>
    r.test(v);
const oneOf =
  (...l: string[]): Check =>
  (v) =>
    l.includes(v);
const bool01 = oneOf("0", "1");
const never: Check = () => false;

const NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
const TAGS = /^[a-z0-9_][a-z0-9_.+-]*(;[a-z0-9_][a-z0-9_.+-]*)*$/;
const CPU = /^[A-Za-z0-9_.-]+(,flags=[+-][A-Za-z0-9_.-]+(;[+-][A-Za-z0-9_.-]+)*)?$/;
const MACHINE = /^(pc|q35|pc-(i440fx|q35)-[0-9.]+(\+pve\d+)?)$/;
const BOOT = /^order=[a-z0-9]+(;[a-z0-9]+)*$/;
const OSTYPES = "other wxp w2k w2k3 w2k8 wvista win7 win8 win10 win11 l24 l26 solaris".split(" ");
const SCSIHW = "lsi lsi53c810 virtio-scsi-pci virtio-scsi-single megasas pvscsi".split(" ");

/** Closed-list and pattern checks shared with the creation wizards. */
export const isGuestName = (s: unknown): s is string => typeof s === "string" && NAME.test(s);
export const isOstype = (s: unknown): s is string => typeof s === "string" && OSTYPES.includes(s);
export const isScsihw = (s: unknown): s is string => typeof s === "string" && SCSIHW.includes(s);
export const isMachine = (s: unknown): s is string => typeof s === "string" && MACHINE.test(s);
export const isBios = (s: unknown): s is string => s === "seabios" || s === "ovmf";
export const isCpuModel = (s: unknown): s is string => typeof s === "string" && CPU.test(s);

const VOLUME = /^[A-Za-z0-9_./-]+$/;
const SIZE = /^[1-9]\d*[KMGT]?$/;
const MAC = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const IFNAME = /^[A-Za-z0-9_-]{1,15}$/;
const BRIDGE = /^[A-Za-z0-9_.-]{1,40}$/;
export const isBridgeName = (s: unknown): s is string => typeof s === "string" && BRIDGE.test(s);
const IPV4_CIDR = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;
const IPV6_CIDR = /^[0-9A-Fa-f:.]+\/\d{1,3}$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV6 = /^[0-9A-Fa-f:.]+$/;
const MP_PATH = /^\/[A-Za-z0-9_./-]*$/;

const PROP_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Strict tokenizer for a property string: the structure validated is exactly the one forwarded.
 * Null on an empty element, a duplicate key, a bare element after the first, an empty or odd key,
 * a value holding "=" or a newline.
 */
function props(v: string): Record<string, string> | null {
  if (v === "" || /[\r\n]/.test(v)) return null;
  const out: Record<string, string> = Object.create(null);
  const parts = v.split(",");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string;
    if (part === "") return null;
    const eq = part.indexOf("=");
    let key: string;
    let val: string;
    if (eq < 0) {
      if (i !== 0) return null;
      key = "";
      val = part;
    } else {
      key = part.slice(0, eq);
      val = part.slice(eq + 1);
      if (!PROP_KEY.test(key) || FORBIDDEN_KEYS.has(key) || val.includes("=")) return null;
    }
    if (Object.hasOwn(out, key)) return null;
    out[key] = val;
  }
  return out;
}

/** A property string whose keys all belong to a closed list, each with its own check. */
const propString =
  (spec: Record<string, Check>, extra?: (p: Record<string, string>) => boolean): Check =>
  (v) => {
    const p = props(v);
    if (p === null) return false;
    for (const [k, val] of Object.entries(p)) {
      const check = Object.hasOwn(spec, k) ? spec[k] : undefined;
      if (!check || !check(val)) return false;
    }
    return extra ? extra(p) : true;
  };

const isNewSize = (s: string): boolean => INT.test(s) && Number(s) >= 1 && Number(s) <= 65536;
/** "<storage>:<GiB>" for a new volume, "<storage>:<volume>" for an existing one. */
const isVolRef = (s: string): boolean => {
  const i = s.indexOf(":");
  if (i < 0) return false;
  const storage = s.slice(0, i);
  const vol = s.slice(i + 1);
  if (!isStorageName(storage) || vol === "") return false;
  if (/^\d+$/.test(vol)) return isNewSize(vol);
  return VOLUME.test(vol) && !vol.includes("..");
};

const qemuDisk: Check = propString(
  {
    "": (v) => v === "none" || isVolRef(v),
    size: re(SIZE),
    discard: oneOf("on", "ignore"),
    ssd: bool01,
    iothread: bool01,
    cache: oneOf("none", "writethrough", "writeback", "directsync", "unsafe"),
    backup: bool01,
    replicate: bool01,
    media: oneOf("disk", "cdrom"),
    aio: oneOf("native", "threads", "io_uring"),
    format: oneOf("raw", "qcow2", "vmdk"),
    ro: bool01,
    snapshot: bool01,
    detect_zeroes: bool01,
    serial: re(/^[A-Za-z0-9_-]{1,20}$/),
    queues: int(1, 64),
  },
  (p) => {
    const first = p[""];
    if (first === undefined) return false;
    const cdromForm = first === "none" || /^[^:]+:iso\//.test(first);
    if (cdromForm) return p.media === "cdrom";
    if (p.media === "cdrom") return /^[^:]+:vm-\d+-cloudinit$/.test(first);
    return true;
  },
);

const isTrunks: Check = (v) => v.split(";").every((id) => INT.test(id) && Number(id) >= 1 && Number(id) <= 4094);

const QEMU_MODELS = ["virtio", "e1000", "e1000e", "rtl8139", "vmxnet3"];
const qemuNet: Check = (v) => {
  const p = props(v);
  if (p === null) return false;
  const models = Object.keys(p).filter(
    (k) => QEMU_MODELS.includes(k) || (k === "" && QEMU_MODELS.includes(p[k] ?? "")),
  );
  if (models.length !== 1) return false;
  const spec: Record<string, Check> = {
    bridge: re(BRIDGE),
    tag: int(1, 4094),
    firewall: bool01,
    link_down: bool01,
    rate: decimal(0, 10_000_000),
    mtu: int(1, 65520),
    queues: int(1, 64),
    trunks: isTrunks,
    macaddr: re(MAC),
  };
  for (const [k, val] of Object.entries(p)) {
    if (k === models[0]) {
      if (k !== "" && val !== "" && !MAC.test(val)) return false;
      continue;
    }
    const check = Object.hasOwn(spec, k) ? spec[k] : undefined;
    if (!check || !check(val)) return false;
  }
  return true;
};

const lxcMp: Check = propString(
  {
    "": isVolRef,
    mp: (v) => MP_PATH.test(v) && !v.includes(".."),
    size: re(SIZE),
    backup: bool01,
    ro: bool01,
    acl: bool01,
    quota: bool01,
    replicate: bool01,
    shared: bool01,
    mountoptions: re(/^(noatime|lazytime|nodev|nosuid|noexec)(;(noatime|lazytime|nodev|nosuid|noexec))*$/),
  },
  (p) => p[""] !== undefined && p.mp !== undefined,
);

const lxcNet: Check = propString({
  name: re(IFNAME),
  bridge: re(BRIDGE),
  hwaddr: re(MAC),
  ip: (v) => v === "dhcp" || v === "manual" || IPV4_CIDR.test(v),
  gw: re(IPV4),
  ip6: (v) => v === "auto" || v === "dhcp" || v === "manual" || IPV6_CIDR.test(v),
  gw6: re(IPV6),
  tag: int(1, 4094),
  firewall: bool01,
  link_down: bool01,
  rate: decimal(0, 10_000_000),
  mtu: int(68, 65535),
  trunks: isTrunks,
  type: oneOf("veth"),
});

const startup: Check = propString({ order: int(0, 65535), up: int(0, 65535), down: int(0, 65535) });

const IDX_255 = "([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])";
const IDX_NET = "([0-9]|[12][0-9]|3[01])";
const keyRe = (s: string): RegExp => new RegExp(`^${s}$`);

const QEMU_DISK_KEY = keyRe("(scsi([0-9]|[12][0-9]|30)|virtio([0-9]|1[0-5])|sata[0-5]|ide[0-3])");
const LXC_DISK_KEY = keyRe(`(rootfs|mp${IDX_255})`);
const UNUSED = keyRe(`unused${IDX_255}`);

const common = (extraKeys: ConfigKeySpec[]): ConfigKeySpec[] => [
  { pattern: /^description$/, valid: isNoteText },
  { pattern: /^tags$/, valid: re(TAGS) },
  { pattern: /^onboot$/, valid: bool01 },
  { pattern: /^protection$/, valid: bool01 },
  { pattern: /^memory$/, valid: int(16, 4194304) },
  { pattern: /^startup$/, valid: startup },
  { pattern: UNUSED, valid: never },
  ...extraKeys,
];

export const CONFIG_KEYS: Record<GuestType, ConfigKeySpec[]> = {
  qemu: common([
    { pattern: /^name$/, valid: re(NAME) },
    { pattern: /^numa$/, valid: bool01 },
    { pattern: /^tablet$/, valid: bool01 },
    { pattern: /^(cores|sockets)$/, valid: int(1, 128) },
    { pattern: /^vcpus$/, valid: int(0, 512) },
    { pattern: /^cpu$/, valid: re(CPU) },
    { pattern: /^balloon$/, valid: int(0, 4194304) },
    { pattern: /^ostype$/, valid: oneOf(...OSTYPES) },
    { pattern: /^machine$/, valid: re(MACHINE) },
    { pattern: /^bios$/, valid: oneOf("seabios", "ovmf") },
    { pattern: /^scsihw$/, valid: oneOf(...SCSIHW) },
    { pattern: /^boot$/, valid: re(BOOT) },
    {
      pattern: /^agent$/,
      valid: propString({
        "": bool01,
        enabled: bool01,
        fstrim_cloned_disks: bool01,
        "freeze-fs-on-backup": bool01,
        type: oneOf("virtio", "isa"),
      }),
    },
    { pattern: QEMU_DISK_KEY, valid: qemuDisk },
    { pattern: keyRe(`net${IDX_NET}`), valid: qemuNet },
  ]),
  lxc: common([
    { pattern: /^hostname$/, valid: re(NAME) },
    { pattern: /^cores$/, valid: int(1, 8192) },
    { pattern: /^cpulimit$/, valid: decimal(0, 8192) },
    { pattern: /^cpuunits$/, valid: int(0, 500000) },
    { pattern: /^swap$/, valid: int(0, 4194304) },
    { pattern: keyRe(`mp${IDX_255}`), valid: lxcMp },
    { pattern: keyRe(`net${IDX_NET}`), valid: lxcNet },
    {
      pattern: /^features$/,
      valid: propString({ nesting: bool01, keyctl: bool01, fuse: bool01, mknod: bool01 }),
    },
  ]),
};

/** True when key names an existing-disk slot that can be resized. */
export const isDiskKey = (type: GuestType, key: string): boolean =>
  (type === "qemu" ? QEMU_DISK_KEY : LXC_DISK_KEY).test(key);

const specFor = (type: GuestType, key: string): ConfigKeySpec | undefined =>
  CONFIG_KEYS[type].find((s) => s.pattern.test(key));

/** Error message (no accents) when the change is not allowed, null otherwise. Nothing is sent when it fails. */
export function checkConfigChange(type: GuestType, set: Record<string, string>, del: string[]): string | null {
  if (type !== "qemu" && type !== "lxc") return "type invalide";
  if (typeof set !== "object" || set === null || Array.isArray(set) || !Array.isArray(del))
    return "modification invalide";
  const keys = Object.keys(set);
  if (keys.length === 0 && del.length === 0) return "aucune modification";
  for (const k of keys) {
    const spec = specFor(type, k);
    if (!spec) return `cle de configuration non autorisee: ${k}`;
    const v = set[k];
    if (typeof v !== "string" || !spec.valid(v)) return `valeur invalide pour ${k}`;
  }
  const seen = new Set<string>();
  for (const k of del) {
    if (typeof k !== "string" || !specFor(type, k)) return `suppression non autorisee: ${String(k).slice(0, 40)}`;
    if (Object.hasOwn(set, k)) return `cle a la fois modifiee et supprimee: ${k}`;
    if (seen.has(k)) return `suppression en double: ${k}`;
    seen.add(k);
  }
  return null;
}
