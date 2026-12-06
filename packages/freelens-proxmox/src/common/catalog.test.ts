import { describe, expect, it, vi } from "vitest";
import { PROXMOX_ENTITY_UID, PROXMOX_ICON, ProxmoxCategory, proxmoxEntity, setProxmoxPageOpener } from "./catalog";

describe("ProxmoxEntity", () => {
  it("is the single workspace entity of the freelens.app group", () => {
    const entity = proxmoxEntity();
    expect(entity.getId()).toBe(PROXMOX_ENTITY_UID);
    expect(entity.getId()).toBe("freelens-proxmox-workspace");
    expect(entity.apiVersion).toBe("freelens.app/v1alpha1");
    expect(entity.kind).toBe("ProxmoxWorkspace");
    expect(entity.getName()).toBe("Proxmox");
    expect(entity.metadata.source).toBe("freelens-proxmox");
  });

  it("onRun opens the proxmox page", () => {
    const open = vi.fn();
    setProxmoxPageOpener(open);
    proxmoxEntity().onRun();
    expect(open).toHaveBeenCalledWith("proxmox");
    setProxmoxPageOpener(undefined);
  });

  it("its category declares its group, version and kind", () => {
    const category = new ProxmoxCategory();
    const entity = proxmoxEntity();
    expect(`${category.spec.group}/${category.spec.versions[0]!.name}`).toBe(entity.apiVersion);
    expect(category.spec.names.kind).toBe(entity.kind);
    expect(category.metadata).toEqual({ name: "Proxmox", icon: PROXMOX_ICON });
  });

  it("uses the dns Material Icons ligature on an orange tile", () => {
    expect(PROXMOX_ICON).toBe("dns");
    expect(proxmoxEntity().spec.icon).toEqual({
      src: expect.stringMatching(/^data:image\/svg\+xml/),
      background: "#e57000",
    });
  });
});
