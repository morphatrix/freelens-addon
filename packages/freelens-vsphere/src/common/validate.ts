import type { HostAction, VmAction, VsObject } from "./types";

const USER_UPN = /^[^\s@\\]{1,128}@[A-Za-z0-9.-]{1,128}$/;
const USER_DOWNLEVEL = /^[A-Za-z0-9.-]{1,64}\\[^\s@\\]{1,128}$/;
const MOREF = /^[a-z]+-[a-z]*[0-9]+$/;
const TASK_REF = /^task-[0-9]+$/;
const SESSION_TASK_REF = /^session\[[0-9a-f-]+\][0-9a-f-]+$/;
const DNS_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV6_CHARS = /^[0-9A-Fa-f:.]+$/;

const VM_ACTIONS: readonly VmAction[] = ["powerOn", "powerOff", "suspend", "reset", "shutdownGuest", "rebootGuest"];
const HOST_ACTIONS: readonly HostAction[] = ["enterMaintenance", "exitMaintenance"];

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Largest binary console frame accepted from the renderer. */
export const MAX_FRAME_BYTES = 1024 * 1024;

/** Largest WebSocket message accepted from the ESXi: a full framebuffer update is one message (measured 4 MB). */
export const MAX_INCOMING_FRAME_BYTES = 64 * 1024 * 1024;

/** Console session id: a lowercase UUID created by the renderer. */
export const isSessionId = (s: unknown): s is string => typeof s === "string" && SESSION_ID.test(s);

export const isUsername = (s: unknown): s is string =>
  typeof s === "string" && (USER_UPN.test(s) || USER_DOWNLEVEL.test(s));
export const isMoRef = (s: unknown): s is string => typeof s === "string" && s.length <= 32 && MOREF.test(s);
export const isTaskRef = (s: unknown): s is string =>
  typeof s === "string" && (TASK_REF.test(s) || SESSION_TASK_REF.test(s));
export const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535;

const isIpv4 = (s: string): boolean =>
  /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split(".").every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255);
/** Permissive, bracket-free IPv6 check: hex groups and colons, at least two colons. */
const isIpv6 = (s: string): boolean =>
  s.length <= 45 && IPV6_CHARS.test(s) && (s.match(/:/g) ?? []).length >= 2 && !s.includes(":::");

/** DNS name, IPv4 or IPv6 address (no brackets). */
export const isAddress = (s: unknown): s is string => {
  if (typeof s !== "string" || s === "" || s.length > 253) return false;
  if (isIpv4(s) || isIpv6(s)) return true;
  if (/^[0-9.]+$/.test(s)) return false;
  return s.split(".").every((l) => DNS_LABEL.test(l));
};

export const isVmAction = (s: unknown): s is VmAction =>
  typeof s === "string" && (VM_ACTIONS as readonly string[]).includes(s);
export const isHostAction = (s: unknown): s is HostAction =>
  typeof s === "string" && (HOST_ACTIONS as readonly string[]).includes(s);

/** Actions offered for a VM in its current state; none for templates and unknown power states. */
export function vmActionsFor(o: VsObject): VmAction[] {
  if (o.kind !== "vm" || o.template) return [];
  if (o.powerState === "poweredOff" || o.powerState === "suspended") return ["powerOn"];
  if (o.powerState !== "poweredOn") return [];
  const guest: VmAction[] = o.toolsStatus === "guestToolsRunning" ? ["shutdownGuest", "rebootGuest"] : [];
  return [...guest, "suspend", "reset", "powerOff"];
}

/** Maintenance action offered for an ESXi host. */
export function hostActionsFor(o: VsObject): HostAction[] {
  if (o.kind !== "host") return [];
  return o.maintenance ? ["exitMaintenance"] : ["enterMaintenance"];
}

const ISO_PATH = /^\[[^\]]+\] .+\.iso$/i;
const ISO_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_ISO_LENGTH = 1024;

/** Datastore path of an ISO, `[datastore] dir/file.iso` (extension in any case): no `..`, no control character. */
export const isIsoPath = (s: unknown): s is string =>
  typeof s === "string" && s.length <= MAX_ISO_LENGTH && ISO_PATH.test(s) && !s.includes("..") && !ISO_CONTROL.test(s);

const DS_SEGMENT_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** One name of a datastore path: 1 to 255 characters, no slash, backslash, control character, dot names or edge spaces. */
export const isDsSegment = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length >= 1 &&
  s.length <= 255 &&
  s !== "." &&
  s !== ".." &&
  !s.includes("/") &&
  !s.includes("\\") &&
  s === s.trim() &&
  !DS_SEGMENT_CONTROL.test(s) &&
  s.isWellFormed() &&
  !/[\uFFFE\uFFFF]/.test(s);
