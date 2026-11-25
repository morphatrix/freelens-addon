import { describe, expect, it } from "vitest";
import {
  cloneDraftErrors,
  cloneFullForced,
  ctDraftErrors,
  defaultCtDraft,
  defaultVmDraft,
  destroyBlocker,
  NO_CT_TEMPLATE,
  vmDraftErrors,
} from "./guest-forms";

import type { NodeCaps, PveResource } from "../common/types";

const capsJarvis: NodeCaps = {
  bridges: ["vmbr0", "vmbr1"],
  storages: [
    { storage: "local", content: ["iso", "vztmpl", "backup"] },
    { storage: "local-lvm", content: ["images", "rootdir"], avail: 1e12 },
  ],
  isos: ["local:iso/debian.iso"],
  templates: ["local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst"],
  cpuModels: ["host", "x86-64-v2-AES"],
  machines: ["pc", "q35"],
  clusterNodes: ["jarvis"],
};
const noTemplate: NodeCaps = { ...capsJarvis, templates: [] };

const guest = (over: Partial<PveResource> = {}): PveResource => ({
  id: "qemu/102",
  type: "qemu",
  node: "jarvis",
  name: "t",
  status: "stopped",
  vmid: 102,
  ...over,
});

describe("defaultVmDraft", () => {
  it("takes the first images storage and the first bridge", () => {
    const d = defaultVmDraft(102, capsJarvis);
    expect(d).toMatchObject({
      vmid: 102,
      ostype: "l26",
      cores: 2,
      sockets: 1,
      cpu: "host",
      memory: 2048,
      scsihw: "virtio-scsi-single",
      bridge: "vmbr0",
      agent: true,
      start: false,
      disk: { storage: "local-lvm", gib: 32 },
    });
  });
});

describe("vmDraftErrors", () => {
  it("accepts the default draft once named", () => {
    expect(vmDraftErrors({ ...defaultVmDraft(102, capsJarvis), name: "web" }, capsJarvis)).toEqual([]);
  });
  it("refuses a name with a space with one error", () => {
    expect(vmDraftErrors({ ...defaultVmDraft(102, capsJarvis), name: "a b" }, capsJarvis)).toHaveLength(1);
  });
  it("refuses a disk storage without images content", () => {
    const d = { ...defaultVmDraft(102, capsJarvis), name: "web", disk: { storage: "local", gib: 8 } };
    expect(vmDraftErrors(d, capsJarvis)).toHaveLength(1);
  });
  it("refuses out of range values", () => {
    const d = { ...defaultVmDraft(99, capsJarvis), name: "web", cores: 0, memory: 8, vlan: 5000 };
    expect(vmDraftErrors(d, capsJarvis)).toHaveLength(4);
  });
  it("refuses an unknown iso", () => {
    const d = { ...defaultVmDraft(102, capsJarvis), name: "web", iso: "local:iso/x y.iso" };
    expect(vmDraftErrors(d, capsJarvis)).toHaveLength(1);
  });
});

describe("defaultCtDraft", () => {
  it("takes the first rootdir storage and the first template", () => {
    expect(defaultCtDraft(103, capsJarvis)).toMatchObject({
      vmid: 103,
      cores: 1,
      memory: 512,
      swap: 512,
      ip: "dhcp",
      unprivileged: true,
      nesting: true,
      start: false,
      bridge: "vmbr0",
      rootfs: { storage: "local-lvm", gib: 8 },
      template: "local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst",
    });
  });
});

describe("ctDraftErrors", () => {
  const base = (caps: NodeCaps) => ({ ...defaultCtDraft(103, caps), hostname: "ct1" });
  it("accepts a complete draft", () => {
    expect(ctDraftErrors(base(capsJarvis), capsJarvis)).toEqual([]);
  });
  it("reports the missing template with the exact message", () => {
    expect(ctDraftErrors(base(noTemplate), noTemplate)).toEqual([NO_CT_TEMPLATE]);
    expect(NO_CT_TEMPLATE).toBe("Aucun template de conteneur sur ce nœud (téléchargement en 0.5).");
  });
  it("validates the static address, gateway, password and keys", () => {
    const d = { ...base(capsJarvis), ip: "10.0.0.5", gw: "10.0.0.300", password: "abc", sshKeys: "nope" };
    expect(ctDraftErrors(d, capsJarvis)).toHaveLength(4);
  });
  it("accepts a CIDR with a gateway", () => {
    expect(ctDraftErrors({ ...base(capsJarvis), ip: "10.0.0.5/24", gw: "10.0.0.1" }, capsJarvis)).toEqual([]);
  });
  it("refuses a gateway with dhcp", () => {
    expect(ctDraftErrors({ ...base(capsJarvis), gw: "10.0.0.1" }, capsJarvis)).toHaveLength(1);
  });
});

describe("cloneDraftErrors", () => {
  it("checks id and name", () => {
    expect(cloneDraftErrors({ newid: 5, name: "a b", full: true })).toHaveLength(2);
    expect(cloneDraftErrors({ newid: 200, name: "copy", full: true })).toEqual([]);
  });
});

describe("destroyBlocker", () => {
  it("blocks a running guest", () => {
    expect(destroyBlocker(guest({ status: "running" }), false)).toBe("Arrêtez d’abord l’invité.");
  });
  it("blocks a protected guest", () => {
    expect(destroyBlocker(guest(), true)).toBe("Protection activée.");
  });
  it("allows a stopped unprotected guest", () => {
    expect(destroyBlocker(guest(), false)).toBeNull();
  });
});

describe("cloneFullForced", () => {
  it("forces a full clone unless the guest is a template", () => {
    expect(cloneFullForced(guest())).toBe(true);
    expect(cloneFullForced(guest({ template: false }))).toBe(true);
    expect(cloneFullForced(guest({ template: true }))).toBe(false);
  });
});
