import { describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerVmHandlers } from "./ipc-vm";

const TASK = `<X><returnval type="Task">task-9</returnval></X>`;

function prop(name: string, val: string): string {
  return `<propSet><name>${name}</name><val>${val}</val></propSet>`;
}
function objs(props: string): string {
  return `<RetrievePropertiesExResponse><returnval><objects><obj type="X">x</obj>${props}</objects></returnval></RetrievePropertiesExResponse>`;
}

function setup(opts: { template?: string; host?: string; parent?: string; pool?: string } = {}) {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  const refresh = vi.fn();
  const session = {
    serviceContent: async () => ({ propertyCollector: "pc" }),
    sessionKey: () => "k",
    call: async (b: string) => {
      bodies.push(b);
      if (!b.startsWith("<RetrievePropertiesEx")) return parseXml(TASK);
      if (b.includes("<type>VirtualMachine</type>")) {
        const p = b.includes("config.annotation")
          ? prop("config.annotation", "a &amp; b")
          : prop("config.template", opts.template ?? "true") + prop("runtime.host", opts.host ?? "host-9");
        return parseXml(objs(p));
      }
      if (b.includes("<type>HostSystem</type>")) return parseXml(objs(prop("parent", opts.parent ?? "domain-c8")));
      return parseXml(objs(prop("resourcePool", opts.pool ?? "resgroup-11")));
    },
  };
  registerVmHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: { get: async () => session as never },
    refresh,
    taskRefOf: () => "task-9",
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  const actions = () => bodies.filter((b) => !b.startsWith("<RetrievePropertiesEx"));
  return { call, bodies, actions, refresh };
}

describe("vm lifecycle handlers", () => {
  it("trims the name on rename", async () => {
    const t = setup();
    await t.call(IPC.vmRename, "h1", "vm-1", "  web  ");
    expect(t.actions()).toEqual([
      `<Rename_Task><_this type="VirtualMachine">vm-1</_this><newName>web</newName></Rename_Task>`,
    ]);
  });
  it("destroys, renames and sets notes with the exact bodies", async () => {
    const t = setup();
    expect(await t.call(IPC.vmDelete, "h1", "vm-1")).toBe("task-9");
    expect(await t.call(IPC.vmRename, "h1", "vm-1", `a<&"b`)).toBe("task-9");
    expect(await t.call(IPC.vmNotesSet, "h1", "vm-1", "l1\nl2 <x>")).toBe("task-9");
    expect(await t.call(IPC.vmNotesSet, "h1", "vm-1", "")).toBe("task-9");
    expect(t.actions()).toEqual([
      `<Destroy_Task><_this type="VirtualMachine">vm-1</_this></Destroy_Task>`,
      `<Rename_Task><_this type="VirtualMachine">vm-1</_this><newName>a&lt;&amp;&quot;b</newName></Rename_Task>`,
      `<ReconfigVM_Task><_this type="VirtualMachine">vm-1</_this><spec><annotation>l1&#10;l2 &lt;x&gt;</annotation></spec></ReconfigVM_Task>`,
      `<ReconfigVM_Task><_this type="VirtualMachine">vm-1</_this><spec><annotation></annotation></spec></ReconfigVM_Task>`,
    ]);
    expect(t.refresh).toHaveBeenCalledTimes(4);
  });

  it("reads the notes", async () => {
    const t = setup();
    expect(await t.call(IPC.vmNotesGet, "h1", "vm-1")).toBe("a & b");
  });

  it("validates host, VM id, name and notes without any mutation", async () => {
    const t = setup();
    await expect(t.call(IPC.vmDelete, "nope", "vm-1")).rejects.toThrow("hote inconnu");
    for (const id of ["host-1", "vm-1<", 3, "datastore-1"]) {
      await expect(t.call(IPC.vmDelete, "h1", id)).rejects.toThrow("VM invalide");
      await expect(t.call(IPC.vmMarkTemplate, "h1", id)).rejects.toThrow("VM invalide");
    }
    for (const n of ["", "   ", "x".repeat(81), "a\nb", "a\u0000", 5]) {
      await expect(t.call(IPC.vmRename, "h1", "vm-1", n)).rejects.toThrow("nom de VM invalide");
    }
    for (const n of ["x".repeat(4097), "a\u0000", "a\u0007", 5]) {
      await expect(t.call(IPC.vmNotesSet, "h1", "vm-1", n)).rejects.toThrow("notes invalides");
    }
    expect(t.bodies).toEqual([]);
    await t.call(IPC.vmRename, "h1", "vm-1", "x".repeat(80));
    await t.call(IPC.vmNotesSet, "h1", "vm-1", "x".repeat(4096));
  });

  it("marks as template", async () => {
    const t = setup();
    await t.call(IPC.vmMarkTemplate, "h1", "vm-1");
    expect(t.actions()).toEqual([`<MarkAsTemplate><_this type="VirtualMachine">vm-1</_this></MarkAsTemplate>`]);
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it("converts back with the host and the pool read in vCenter", async () => {
    const t = setup();
    await t.call(IPC.vmMarkVm, "h1", "vm-1");
    expect(t.actions()).toEqual([
      `<MarkAsVirtualMachine><_this type="VirtualMachine">vm-1</_this><pool type="ResourcePool">resgroup-11</pool>` +
        `<host type="HostSystem">host-9</host></MarkAsVirtualMachine>`,
    ]);
    expect(t.bodies[2]).toContain(`<obj type="ClusterComputeResource">domain-c8</obj>`);
    expect(t.refresh).toHaveBeenCalledTimes(1);
  });

  it("uses the compute resource of a standalone host", async () => {
    const t = setup({ parent: "domain-s7" });
    await t.call(IPC.vmMarkVm, "h1", "vm-1");
    expect(t.bodies[2]).toContain(`<obj type="ComputeResource">domain-s7</obj>`);
  });

  it("refuses a non-template or an unusable placement", async () => {
    await expect(setup({ template: "false" }).call(IPC.vmMarkVm, "h1", "vm-1")).rejects.toThrow("pas un modele");
    await expect(setup({ host: "vm-3" }).call(IPC.vmMarkVm, "h1", "vm-1")).rejects.toThrow("hote du modele");
    await expect(setup({ parent: "group-h4" }).call(IPC.vmMarkVm, "h1", "vm-1")).rejects.toThrow("cluster");
    const t = setup({ pool: "x" });
    await expect(t.call(IPC.vmMarkVm, "h1", "vm-1")).rejects.toThrow("pool");
    expect(t.actions()).toEqual([]);
  });
});

describe("vm hardware handlers", () => {
  it("refuses a bad change or another object type before any call", async () => {
    const t = setup();
    await expect(t.call(IPC.vmReconfigure, "h1", "vm-1", { kind: "cpu", numCPU: 4 })).rejects.toThrow();
    await expect(t.call(IPC.vmReconfigure, "h1", "host-1", { kind: "memory", memoryMB: 1024 })).rejects.toThrow(
      /VM invalide/,
    );
    await expect(t.call(IPC.vmReconfigure, "nope", "vm-1", { kind: "memory", memoryMB: 1024 })).rejects.toThrow(
      /hote inconnu/,
    );
    expect(t.bodies).toEqual([]);
  });
});
