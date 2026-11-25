import { describe, expect, it } from "vitest";
import { checkConfigChange, isDiskKey } from "./config-keys";

describe("checkConfigChange accepts", () => {
  it.each([
    ["qemu", { cores: "4", memory: "4096" }, []],
    ["qemu", { scsi1: "local-lvm:32,discard=on,ssd=1" }, []],
    ["qemu", { scsi1: "local-lvm:vm-101-disk-1,discard=on,size=32G" }, []],
    ["qemu", { net1: "virtio,bridge=vmbr0,tag=20" }, []],
    ["qemu", { net1: "virtio=BC:24:11:90:52:1C,bridge=vmbr0,firewall=1" }, []],
    ["qemu", { ide2: "local:iso/debian.iso,media=cdrom" }, []],
    ["qemu", { ide0: "local-lvm:vm-101-cloudinit,media=cdrom" }, []],
    ["qemu", { ide2: "none,media=cdrom" }, []],
    [
      "qemu",
      { name: "vm-1", tags: "a;b", onboot: "1", agent: "enabled=1,fstrim_cloned_disks=1", boot: "order=scsi0;ide2" },
      [],
    ],
    [
      "qemu",
      {
        startup: "order=1,up=30",
        ostype: "l26",
        machine: "pc-q35-9.0+pve1",
        bios: "ovmf",
        scsihw: "virtio-scsi-single",
      },
      [],
    ],
    ["qemu", {}, ["unused0"]],
    ["qemu", {}, ["scsi1"]],
    ["lxc", { hostname: "ct1", cores: "2", cpulimit: "1.5", swap: "512", memory: "1024" }, []],
    ["lxc", { mp0: "local-lvm:8,mp=/data,backup=1" }, []],
    ["lxc", { net0: "name=eth0,bridge=vmbr0,ip=dhcp,tag=20,firewall=1" }, []],
    ["lxc", { features: "nesting=1,keyctl=1" }, ["unused1"]],
  ] as const)("%s %j del %j", (type, set, del) => {
    expect(checkConfigChange(type, { ...set }, [...del])).toBeNull();
  });
});

describe("checkConfigChange refuses", () => {
  it.each([
    ["args", { args: "-x" }],
    ["hookscript", { hookscript: "local:snippets/x" }],
    ["hostpci0", { hostpci0: "..." }],
    ["usb0", { usb0: "host=1" }],
    ["serial0", { serial0: "socket" }],
    ["lock", { lock: "backup" }],
    ["sshkeys", { sshkeys: "x" }],
    ["cipassword", { cipassword: "x" }],
    ["parent", { parent: "x" }],
    ["snaptime", { snaptime: "1" }],
    ["digest", { digest: "a".repeat(40) }],
    ["unused0 in set", { unused0: "local:vm-1-disk-0" }],
    ["net hookscript", { net0: "virtio,bridge=vmbr0,hookscript=x" }],
    ["newline", { name: "a\nb" }],
    ["cores 0", { cores: "0" }],
    ["cores 129", { cores: "129" }],
    ["memory 8", { memory: "8" }],
    ["memory non numeric", { memory: "1e3" }],
    ["tag 4095", { net0: "virtio,bridge=vmbr0,tag=4095" }],
    ["two models", { net0: "virtio,e1000,bridge=vmbr0" }],
    ["comma-injected disk", { scsi0: "local-lvm:32,discard=on,cache=none=x" }],
    ["disk size 0", { scsi0: "local-lvm:0" }],
    ["disk size 65537", { scsi0: "local-lvm:65537" }],
    ["volume with ..", { scsi0: "local-lvm:../x" }],
    ["iso with extra key", { ide2: "local:iso/debian.iso,media=cdrom,hookscript=x" }],
    ["iso without cdrom", { ide2: "local:iso/debian.iso" }],
    ["none without cdrom", { ide2: "none" }],
    ["cdrom on a data volume", { ide2: "local-lvm:vm-101-disk-0,media=cdrom" }],
    ["cdrom on a new size", { ide2: "local-lvm:8,media=cdrom" }],
    ["disk duplicate key", { scsi0: "local-lvm:8,ssd=0,ssd=1" }],
    ["disk empty element", { scsi0: "local-lvm:8,,ssd=1" }],
    ["disk trailing comma", { scsi0: "local-lvm:8,ssd=1," }],
    ["disk leading comma", { scsi0: ",local-lvm:8" }],
    ["disk empty key", { scsi0: "local-lvm:../x,=local-lvm:8" }],
    ["disk bare after first", { scsi0: "local-lvm:8,ssd" }],
    ["disk __proto__", { scsi0: "local-lvm:8,__proto__=x" }],
    ["disk constructor", { scsi0: "local-lvm:8,constructor=x" }],
    ["disk prototype", { scsi0: "local-lvm:8,prototype=x" }],
    ["net duplicate key", { net0: "virtio,bridge=vmbr0,bridge=vmbr1" }],
    ["net empty element", { net0: "virtio,,bridge=vmbr0" }],
    ["net trailing comma", { net0: "virtio,bridge=vmbr0," }],
    ["net leading comma", { net0: ",virtio,bridge=vmbr0" }],
    ["net empty key", { net0: "virtio,=x" }],
    ["net bare after first", { net0: "virtio,bridge=vmbr0,firewall" }],
    ["net __proto__", { net0: "virtio,__proto__=x" }],
    ["net constructor", { net0: "virtio,constructor=x" }],
    ["net prototype", { net0: "virtio,prototype=x" }],
    ["scsi31", { scsi31: "local-lvm:8" }],
    ["virtio16", { virtio16: "local-lvm:8" }],
    ["sata6", { sata6: "local-lvm:8" }],
    ["ide4", { ide4: "local-lvm:8" }],
    ["net32", { net32: "virtio,bridge=vmbr0" }],
    ["bad ostype", { ostype: "windows" }],
    ["bad bios", { bios: "uefi" }],
    ["bad tags", { tags: "A B" }],
    ["non string", { cores: 4 as unknown as string }],
  ])("qemu %s", (_n, set) => {
    expect(checkConfigChange("qemu", set, [])).toEqual(expect.any(String));
  });

  it.each([["digest"], ["args"], ["lock"], ["hostpci0"], ["x\ny"]])("qemu del %s", (k) => {
    expect(checkConfigChange("qemu", {}, [k])).toEqual(expect.any(String));
  });

  it("refuses a key both set and deleted, and an empty change", () => {
    expect(checkConfigChange("qemu", { cores: "2" }, ["cores"])).toEqual(expect.any(String));
    expect(checkConfigChange("qemu", {}, [])).toEqual(expect.any(String));
  });

  it.each([
    ["mp256", { mp256: "local-lvm:8,mp=/d" }],
    ["mp no path", { mp0: "local-lvm:8" }],
    ["mp traversal", { mp0: "local-lvm:8,mp=/a/../b" }],
    ["cores 8193", { cores: "8193" }],
    ["cpulimit bad", { cpulimit: "1.5.2" }],
    ["lxc net bad key", { net0: "name=eth0,bridge=vmbr0,hookscript=x" }],
    ["features bad", { features: "mount=nfs" }],
    ["rootfs", { rootfs: "local-lvm:8" }],
    ["lxc qemu key", { scsi0: "local-lvm:8" }],
    ["hostname bad", { hostname: "-x" }],
  ])("lxc %s", (_n, set) => {
    expect(checkConfigChange("lxc", set, [])).toEqual(expect.any(String));
  });
});

describe("isDiskKey", () => {
  it.each([
    ["qemu", "scsi0", true],
    ["qemu", "ide3", true],
    ["qemu", "ide4", false],
    ["qemu", "net0", false],
    ["qemu", "unused0", false],
    ["lxc", "rootfs", true],
    ["lxc", "mp3", true],
    ["lxc", "scsi0", false],
  ] as const)("%s %s", (t, k, ok) => {
    expect(isDiskKey(t, k)).toBe(ok);
  });
});
