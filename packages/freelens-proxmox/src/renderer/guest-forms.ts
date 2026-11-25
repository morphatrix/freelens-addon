import { isBios, isBridgeName, isCpuModel, isGuestName, isMachine, isOstype, isScsihw } from "../common/config-keys";
import {
  isCtPassword,
  isIpCidr,
  isIpv4,
  isIsoVolid,
  isNewVmid,
  isSshPublicKeys,
  isStorageName,
  isTemplateVolid,
} from "../common/validate";

import type { CloneDraft, CtDraft, NodeCaps, PveResource, VmDraft } from "../common/types";

export const NO_CT_TEMPLATE = "Aucun template de conteneur sur ce nœud (téléchargement en 0.5).";

const inRange = (n: unknown, min: number, max: number): boolean =>
  Number.isInteger(n) && (n as number) >= min && (n as number) <= max;

/** First storage of the node that holds this content type. */
export const firstStorage = (caps: NodeCaps, content: "images" | "rootdir"): string =>
  caps.storages.find((s) => s.content.includes(content))?.storage ?? "";

const hasContent = (caps: NodeCaps, storage: string, content: "images" | "rootdir"): boolean =>
  caps.storages.some((s) => s.storage === storage && s.content.includes(content));

/** Integer from a text field; NaN when the text is not a plain non-negative integer. */
export const parseIntField = (text: string): number =>
  /^\d{1,10}$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;

export function defaultVmDraft(vmid: number, caps: NodeCaps): VmDraft {
  return {
    vmid,
    name: "",
    ostype: "l26",
    disk: { storage: firstStorage(caps, "images"), gib: 32 },
    cores: 2,
    sockets: 1,
    cpu: "host",
    memory: 2048,
    bridge: caps.bridges[0] ?? "",
    scsihw: "virtio-scsi-single",
    agent: true,
    start: false,
  };
}

export function defaultCtDraft(vmid: number, caps: NodeCaps): CtDraft {
  return {
    vmid,
    hostname: "",
    template: caps.templates[0] ?? "",
    rootfs: { storage: firstStorage(caps, "rootdir"), gib: 8 },
    cores: 1,
    memory: 512,
    swap: 512,
    bridge: caps.bridges[0] ?? "",
    ip: "dhcp",
    unprivileged: true,
    nesting: true,
    start: false,
  };
}

/** Same rules as the main process, so that the wizard shows the errors main would raise. */
export function vmDraftErrors(d: VmDraft, caps: NodeCaps): string[] {
  const e: string[] = [];
  if (!isNewVmid(d.vmid)) e.push("Identifiant invalide : entier de 100 à 999999999.");
  if (!isGuestName(d.name)) e.push("Nom invalide : lettres, chiffres, points et tirets.");
  if (!isOstype(d.ostype)) e.push("Type de système invalide.");
  if (d.iso !== undefined && !isIsoVolid(d.iso)) e.push("Image ISO invalide.");
  if (!isStorageName(d.disk.storage) || !hasContent(caps, d.disk.storage, "images"))
    e.push("Stockage de disque invalide : choisissez un stockage pour les images disque.");
  if (!inRange(d.disk.gib, 1, 65536)) e.push("Taille de disque invalide : 1 à 65536 Gio.");
  if (!inRange(d.cores, 1, 128)) e.push("Nombre de cœurs invalide : 1 à 128.");
  if (!inRange(d.sockets, 1, 4)) e.push("Nombre de sockets invalide : 1 à 4.");
  if (!isCpuModel(d.cpu)) e.push("Modèle de CPU invalide.");
  if (!inRange(d.memory, 16, 4194304)) e.push("Mémoire invalide : 16 à 4194304 Mio.");
  if (d.balloon !== undefined && !inRange(d.balloon, 0, 4194304)) e.push("Ballooning invalide.");
  if (!isBridgeName(d.bridge)) e.push("Pont réseau invalide.");
  if (d.vlan !== undefined && !inRange(d.vlan, 1, 4094)) e.push("VLAN invalide : 1 à 4094.");
  if (d.machine !== undefined && !isMachine(d.machine)) e.push("Machine invalide.");
  if (d.bios !== undefined && !isBios(d.bios)) e.push("BIOS invalide.");
  if (!isScsihw(d.scsihw)) e.push("Contrôleur SCSI invalide.");
  return e;
}

export function ctDraftErrors(d: CtDraft, caps: NodeCaps): string[] {
  const e: string[] = [];
  if (!isNewVmid(d.vmid)) e.push("Identifiant invalide : entier de 100 à 999999999.");
  if (!isGuestName(d.hostname)) e.push("Nom d’hôte invalide : lettres, chiffres, points et tirets.");
  if (caps.templates.length === 0) e.push(NO_CT_TEMPLATE);
  else if (!isTemplateVolid(d.template)) e.push("Modèle de conteneur invalide.");
  if (!isStorageName(d.rootfs.storage) || !hasContent(caps, d.rootfs.storage, "rootdir"))
    e.push("Stockage invalide : choisissez un stockage pour les conteneurs.");
  if (!inRange(d.rootfs.gib, 1, 65536)) e.push("Taille de disque invalide : 1 à 65536 Gio.");
  if (!inRange(d.cores, 1, 8192)) e.push("Nombre de cœurs invalide : 1 à 8192.");
  if (!inRange(d.memory, 16, 4194304)) e.push("Mémoire invalide : 16 à 4194304 Mio.");
  if (!inRange(d.swap, 0, 4194304)) e.push("Swap invalide : 0 à 4194304 Mio.");
  if (!isBridgeName(d.bridge)) e.push("Pont réseau invalide.");
  if (d.vlan !== undefined && !inRange(d.vlan, 1, 4094)) e.push("VLAN invalide : 1 à 4094.");
  if (d.ip !== "dhcp" && !isIpCidr(d.ip)) e.push("Adresse IP invalide : dhcp ou IPv4 avec préfixe (10.0.0.5/24).");
  if (d.gw !== undefined && (d.ip === "dhcp" || !isIpv4(d.gw))) e.push("Passerelle invalide.");
  if (d.password !== undefined && d.password !== "" && !isCtPassword(d.password))
    e.push("Mot de passe invalide : 5 à 64 caractères.");
  if (d.sshKeys !== undefined && d.sshKeys !== "" && !isSshPublicKeys(d.sshKeys))
    e.push("Clés SSH invalides : une clé publique par ligne.");
  return e;
}

export function cloneDraftErrors(d: CloneDraft): string[] {
  const e: string[] = [];
  if (!isNewVmid(d.newid)) e.push("Identifiant invalide : entier de 100 à 999999999.");
  if (!isGuestName(d.name)) e.push("Nom invalide : lettres, chiffres, points et tirets.");
  if (d.storage !== undefined && !isStorageName(d.storage)) e.push("Stockage invalide.");
  return e;
}

/** Why a guest cannot be destroyed now, or null. */
export function destroyBlocker(r: PveResource, protection: boolean): string | null {
  if (r.status === "running") return "Arrêtez d’abord l’invité.";
  if (protection) return "Protection activée.";
  return null;
}

/** A linked clone exists only from a template: any other guest is cloned in full. */
export const cloneFullForced = (r: PveResource): boolean => r.template !== true;
