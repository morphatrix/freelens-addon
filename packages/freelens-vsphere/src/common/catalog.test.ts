import { describe, expect, it, vi } from "vitest";
import { setVspherePageOpener, VSPHERE_ENTITY_UID, VSPHERE_ICON, VsphereCategory, vsphereEntity } from "./catalog";

describe("VsphereEntity", () => {
  it("is the single workspace entity of the freelens.app group", () => {
    const entity = vsphereEntity();
    expect(entity.getId()).toBe(VSPHERE_ENTITY_UID);
    expect(entity.getId()).toBe("freelens-vsphere-workspace");
    expect(entity.apiVersion).toBe("freelens.app/v1alpha1");
    expect(entity.kind).toBe("VsphereWorkspace");
    expect(entity.getName()).toBe("vSphere");
    expect(entity.metadata.source).toBe("freelens-vsphere");
  });

  it("onRun opens the vsphere page", () => {
    const open = vi.fn();
    setVspherePageOpener(open);
    vsphereEntity().onRun();
    expect(open).toHaveBeenCalledWith("vsphere");
    setVspherePageOpener(undefined);
  });

  it("its category declares its group, version and kind", () => {
    const category = new VsphereCategory();
    const entity = vsphereEntity();
    expect(`${category.spec.group}/${category.spec.versions[0]!.name}`).toBe(entity.apiVersion);
    expect(category.spec.names.kind).toBe(entity.kind);
    expect(category.metadata).toEqual({ name: "vSphere", icon: VSPHERE_ICON });
  });

  it("uses the cloud Material Icons ligature on a VMware blue tile", () => {
    expect(VSPHERE_ICON).toBe("cloud");
    expect(vsphereEntity().spec.icon).toEqual({
      src: expect.stringMatching(/^data:image\/svg\+xml/),
      background: "#0091da",
    });
  });
});
