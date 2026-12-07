import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerStorageHandlers } from "./ipc-storage";

import type { StorageTransfers } from "./ipc-storage";

const REF = "session[52cfaaf0-5333-e9e8-21da-97d2f902b71f]5204d5ea-9786-6cc9-61fb-f3edb9aa9ec4";
const RP = (inner: string) =>
  `<RetrievePropertiesExResponse><returnval>${inner}</returnval></RetrievePropertiesExResponse>`;

interface DsOpts {
  dsType?: string;
  /** Files xml answered for a browsed datastore path such as [Datastore] a/b. */
  listing?: (path: string) => string | undefined;
  /** What the vm property answers: absent means the property is missing from the propSet. */
  noVmProp?: boolean;
}

function setup(
  vmx: string[] = [],
  tr?: Partial<StorageTransfers> & { started?: unknown[]; address?: string },
  opts: DsOpts = {},
) {
  let lastSearch = "";
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const clock = { t: 0 };
  const owners = [{ send: () => undefined }, { send: () => undefined }];
  let who = 0;
  const bodies: string[] = [];
  const answer = (b: string): string => {
    if (b.startsWith("<SearchDatastore_Task>")) {
      lastSearch = /<datastorePath>([^<]*)<\/datastorePath>/.exec(b)?.[1] ?? "";
    }
    if (b.startsWith("<SearchDatastore_Task>")) return `<R><returnval type="Task">${REF}</returnval></R>`;
    if (b.startsWith("<DeleteDatastoreFile_Task>")) return `<R><returnval type="Task">task-7</returnval></R>`;
    if (b.startsWith("<MakeDirectory>")) return "<R/>";
    if (b.includes("<type>Task</type>")) {
      return RP(
        `<objects><obj type="Task">${REF}</obj><propSet><name>info.state</name><val>success</val></propSet>` +
          `<propSet><name>info.result</name><val xsi:type="HostDatastoreBrowserSearchResults"><folderPath>[Datastore]</folderPath>` +
          `${opts.listing?.(lastSearch) ?? `<file xsi:type="FolderFileInfo"><path>test</path><fileSize>1</fileSize></file>`}</val></propSet></objects>`,
      );
    }
    if (b.includes("<type>Datastore</type>") && b.includes("<pathSet>vm</pathSet>")) {
      if (opts.noVmProp)
        return RP(
          `<objects><obj type="Datastore">datastore-13</obj><missingSet><path>vm</path><fault><faultstring>NoPermission</faultstring></fault></missingSet></objects>`,
        );
      return RP(
        `<objects><obj type="Datastore">datastore-13</obj><propSet><name>vm</name><val xsi:type="ArrayOfManagedObjectReference">` +
          vmx
            .map((_, i) => `<ManagedObjectReference type="VirtualMachine">vm-${i + 1}</ManagedObjectReference>`)
            .join("") +
          `</val></propSet></objects>`,
      );
    }
    if (b.includes("<type>Datastore</type>")) {
      return RP(
        `<objects><obj type="Datastore">datastore-13</obj><propSet><name>name</name><val>Datastore</val></propSet>` +
          `<propSet><name>browser</name><val>datastoreBrowser-datastore-13</val></propSet>` +
          `<propSet><name>parent</name><val>group-s6</val></propSet>` +
          (opts.dsType ? `<propSet><name>summary.type</name><val>${opts.dsType}</val></propSet>` : "") +
          `</objects>`,
      );
    }
    if (b.includes("<type>Datacenter</type>")) {
      return RP(
        `<objects><obj type="Datacenter">datacenter-3</obj><propSet><name>name</name><val>Datacenter</val></propSet>` +
          `<propSet><name>parent</name><val>group-d1</val></propSet></objects>`,
      );
    }
    if (b.includes("<type>Folder</type>")) {
      return RP(
        `<objects><obj type="Folder">group-s6</obj><propSet><name>parent</name><val>datacenter-3</val></propSet></objects>`,
      );
    }
    return RP(
      vmx
        .map(
          (p, i) =>
            `<objects><obj type="VirtualMachine">vm-${i + 1}</obj><propSet><name>config.files.vmPathName</name><val>${p}</val></propSet>` +
            `<propSet><name>layoutEx.file</name><val><VirtualMachineFileLayoutExFileInfo><name>${p}</name></VirtualMachineFileLayoutExFileInfo>` +
            `<VirtualMachineFileLayoutExFileInfo><name>${p.replace(/[^/]*$/, "disk.vmdk")}</name></VirtualMachineFileLayoutExFileInfo></val></propSet></objects>`,
        )
        .join(""),
    );
  };
  const session = {
    serviceContent: async () => ({ propertyCollector: "pc", fileManager: "FileManager", rootFolder: "group-d1" }),
    sessionKey: () => "k",
    transferCookie: () => 'vmware_soap_session="K"',
    call: async (b: string) => {
      bodies.push(b);
      return parseXml(answer(b));
    },
  };
  registerStorageHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: { get: async () => session as never },
    ...(tr
      ? {
          transfers: {
            manager: { start: (j: unknown) => tr.started?.push(j), cancel: () => undefined },
            dialogs: tr.dialogs as never,
            endpoint: () => ({ address: tr.address ?? "vc", port: 443 }),
            newId: () => "tid",
            now: () => clock.t,
            onFrom: (ch: string, fn: (...a: any[]) => unknown) =>
              handlers.set(ch, async (...a) => fn(owners[who], ...a)),
          } as StorageTransfers,
        }
      : {}),
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  return {
    call,
    bodies,
    clock,
    as: (i: number) => {
      who = i;
    },
  };
}

describe("storage handlers", () => {
  it("browses with names read from vCenter", async () => {
    const t = setup();
    const r = (await t.call(IPC.dsBrowse, "h1", "datastore-13", "")) as { entries: { kind: string }[] };
    expect(r.entries).toEqual([expect.objectContaining({ name: "test", kind: "folder" })]);
    expect(t.bodies.find((b) => b.startsWith("<SearchDatastore_Task>"))).toContain(
      "<datastorePath>[Datastore]</datastorePath>",
    );
    expect(t.bodies.some((b) => b.includes("<type>Folder</type>") || b.includes("<type>Datacenter</type>"))).toBe(
      false,
    );
    await expect(t.call(IPC.dsBrowse, "nope", "datastore-13", "")).rejects.toThrow("hote inconnu");
  });

  it("refuses forged paths and ids before any call", async () => {
    const t = setup();
    for (const ch of [IPC.dsBrowse, IPC.dsMkdir, IPC.dsDelete]) {
      await expect(t.call(ch, "h1", "datastore-13", "../x")).rejects.toThrow("chemin de datastore invalide");
      await expect(t.call(ch, "h1", "datastore-13", "[Other] x")).rejects.toThrow("chemin de datastore invalide");
      await expect(t.call(ch, "h1", "vm-1", "x")).rejects.toThrow(/invalide/);
    }
    await expect(t.call(IPC.dsMkdir, "h1", "datastore-13", "")).rejects.toThrow("chemin de datastore invalide");
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "")).rejects.toThrow("chemin de datastore invalide");
    expect(
      t.bodies.filter((b) => b.startsWith("<SearchDatastore") || b.startsWith("<MakeDir") || b.startsWith("<Delete")),
    ).toHaveLength(0);
  });

  it("creates a folder with the datacenter walked up from the datastore", async () => {
    const t = setup();
    await t.call(IPC.dsMkdir, "h1", "datastore-13", "new");
    expect(t.bodies.at(-1)).toContain(
      '<name>[Datastore] new</name><datacenter type="Datacenter">datacenter-3</datacenter>',
    );
  });

  it("vSAN and vVol: refuses root folders and folders holding a vmx, deletes the rest", async () => {
    const f = (name: string, kind = "FolderFileInfo") => `<file xsi:type="${kind}"><path>${name}</path></file>`;
    for (const dsType of ["vsan", "VVOL"]) {
      const listing = (p: string) =>
        p === "[Datastore]"
          ? f("vm") + f("iso") + f("notes.txt", "FileInfo")
          : p === "[Datastore] vm"
            ? f("vm.vmx", "VmConfigFileInfo")
            : p === "[Datastore] iso/sub"
              ? f("vm.vmx", "VmConfigFileInfo")
              : p === "[Datastore] iso"
                ? f("a.iso", "IsoImageFileInfo") + f("sub") + f("x.vmx", "FileInfo")
                : f("a.iso", "IsoImageFileInfo");
      const t = setup([], undefined, { dsType, listing });
      const msg = "datastore vSAN ou vVol";
      await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "vm")).rejects.toThrow(msg);
      await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "iso")).rejects.toThrow(msg);
      await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "iso/sub")).rejects.toThrow(msg);
      expect(t.bodies.some((b) => b.startsWith("<DeleteDatastoreFile_Task>"))).toBe(false);
      expect(await t.call(IPC.dsDelete, "h1", "datastore-13", "notes.txt")).toBe("task-7");
    }
    const t = setup([], undefined, { dsType: "VMFS" });
    expect(await t.call(IPC.dsDelete, "h1", "datastore-13", "other")).toBe("task-7");
  });

  it("refuses to delete dot-prefixed names, at the root or deeper", async () => {
    const t = setup();
    for (const p of [".sdd.sf", ".vSphere-HA", ".dvsData"]) {
      await expect(t.call(IPC.dsDelete, "h1", "datastore-13", p)).rejects.toThrow("dossier systeme");
    }
    expect(t.bodies.some((b) => b.startsWith("<DeleteDatastoreFile_Task>"))).toBe(false);
    expect(await t.call(IPC.dsDelete, "h1", "datastore-13", "iso/.hidden")).toBe("task-7");
  });

  it("fails closed when vCenter refuses the vm property of the datastore", async () => {
    const t = setup([], undefined, { noVmProp: true });
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "iso/a.iso")).rejects.toThrow("illisible");
  });

  it("refuses to delete a folder holding a registered VM, deletes any other", async () => {
    const t = setup(["[Datastore] test/test.vmx"]);
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "test")).rejects.toThrow("une VM enregistree");
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "test/")).rejects.toThrow("une VM enregistree");
    expect(t.bodies.some((b) => b.startsWith("<DeleteDatastoreFile_Task>"))).toBe(false);
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "test/disk.vmdk")).rejects.toThrow("une VM enregistree");
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "TEST")).rejects.toThrow("une VM enregistree");
    expect(await t.call(IPC.dsDelete, "h1", "datastore-13", "iso/old.iso")).toBe("task-7");
    expect(t.bodies.at(-1)).toContain("<name>[Datastore] iso/old.iso</name>");
  });
});

const FILE_TEST = {
  listing: () => `<file xsi:type="FileInfo"><path>test</path><fileSize>1</fileSize></file>`,
};

describe("transfer handlers", () => {
  it("upload: existing name returns a token, confirming starts that exact file without a second dialog", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-up-"));
    const f = path.join(tmp, "test");
    fs.writeFileSync(f, "x");
    const started: any[] = [];
    let opened = 0;
    const dialogs = {
      open: async () => {
        opened++;
        return f;
      },
      save: async () => undefined,
    };
    const t = setup([], { started, dialogs: dialogs as never }, FILE_TEST);
    expect(await t.call(IPC.dsUpload, "h1", "datastore-13", "")).toEqual({ exists: "test", token: "tid" });
    expect(started).toHaveLength(0);
    expect(await t.call(IPC.dsUploadConfirm, "tid")).toEqual({ id: "tid", name: "test" });
    expect(opened).toBe(1);
    expect(started[0]).toMatchObject({
      method: "PUT",
      path: "/folder/test?dcPath=Datacenter&dsName=Datastore",
      cookie: 'vmware_soap_session="K"',
      localPath: f,
      size: 1,
    });
    await expect(t.call(IPC.dsUploadConfirm, "tid")).rejects.toThrow("confirmation expiree");
    await expect(t.call(IPC.dsUpload, "h1", "datastore-13", "../x")).rejects.toThrow("chemin de datastore invalide");
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("upload token: refused after 2 minutes, from another view, once discarded or forged", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-up-"));
    const f = path.join(tmp, "test");
    fs.writeFileSync(f, "x");
    const started: any[] = [];
    const dialogs = { open: async () => f, save: async () => undefined };
    const t = setup([], { started, dialogs: dialogs as never }, FILE_TEST);
    await t.call(IPC.dsUpload, "h1", "datastore-13", "");
    t.clock.t = 2 * 60_000 + 1;
    await expect(t.call(IPC.dsUploadConfirm, "tid")).rejects.toThrow("confirmation expiree");
    t.clock.t = 0;
    await t.call(IPC.dsUpload, "h1", "datastore-13", "");
    t.as(1);
    await expect(t.call(IPC.dsUploadConfirm, "tid")).rejects.toThrow("confirmation expiree");
    t.as(0);
    await t.call(IPC.dsUpload, "h1", "datastore-13", "");
    await t.call(IPC.dsUploadDiscard, "tid");
    await expect(t.call(IPC.dsUploadConfirm, "tid")).rejects.toThrow("confirmation expiree");
    await expect(t.call(IPC.dsUploadConfirm, "forged")).rejects.toThrow("confirmation expiree");
    expect(started).toHaveLength(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("upload of a new name starts at once", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-up-"));
    const f = path.join(tmp, "fresh.iso");
    fs.writeFileSync(f, "x");
    const started: any[] = [];
    const t = setup([], { started, dialogs: { open: async () => f, save: async () => undefined } as never });
    expect(await t.call(IPC.dsUpload, "h1", "datastore-13", "")).toEqual({ id: "tid", name: "fresh.iso" });
    expect(started).toHaveLength(1);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("upload refuses a registered VM file (first send and confirm) and VM reserved names", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-up-"));
    const mk = (n: string) => {
      const f = path.join(tmp, n);
      fs.writeFileSync(f, "x");
      return f;
    };
    let f = mk("disk.vmdk");
    const started: any[] = [];
    const dialogs = { open: async () => f, save: async () => undefined };
    const t = setup(["[Datastore] test/test.vmx"], { started, dialogs: dialogs as never });
    // Registered VM file: disk.vmdk in test/ via the layout, here uploaded at the root of folder test.
    await expect(t.call(IPC.dsUpload, "h1", "datastore-13", "test")).rejects.toThrow("une VM enregistree");
    expect(started).toHaveLength(0);
    for (const n of [
      "a-flat.vmdk",
      "a-DELTA.vmdk",
      "a-sesparse.vmdk",
      "a-ctk.vmdk",
      "a-rdm.vmdk",
      "a-rdmp.vmdk",
      "x.vmx",
      "x.VMSD",
      "x.vmxf",
      "x.nvram",
    ]) {
      f = mk(n);
      await expect(t.call(IPC.dsUpload, "h1", "datastore-13", "iso")).rejects.toThrow("reserve aux VM");
    }
    expect(started).toHaveLength(0);
    // Confirm path: token issued for a clean name, then the VM registers that file meanwhile.
    f = mk("test");
    const vms: string[] = [];
    const t2 = setup(vms, { started, dialogs: dialogs as never }, FILE_TEST);
    expect(await t2.call(IPC.dsUpload, "h1", "datastore-13", "")).toEqual({ exists: "test", token: "tid" });
    vms.push("[Datastore] test");
    await expect(t2.call(IPC.dsUploadConfirm, "tid")).rejects.toThrow("une VM enregistree");
    expect(started).toHaveLength(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("upload named like an existing folder is refused", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-up-"));
    const f = path.join(tmp, "test");
    fs.writeFileSync(f, "x");
    const started: any[] = [];
    const t = setup([], { started, dialogs: { open: async () => f, save: async () => undefined } as never });
    await expect(t.call(IPC.dsUpload, "h1", "datastore-13", "")).rejects.toThrow("un dossier porte deja ce nom");
    expect(started).toHaveLength(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("upload returns null when the dialog is cancelled", async () => {
    const dialogs = { open: async () => undefined, save: async () => undefined };
    const t = setup([], { started: [], dialogs: dialogs as never });
    expect(await t.call(IPC.dsUpload, "h1", "datastore-13", "")).toBeNull();
  });

  it("download refuses a folder and a forged path", async () => {
    const started: any[] = [];
    const dialogs = { open: async () => undefined, save: async () => "/tmp/out" };
    const t = setup([], { started, dialogs: dialogs as never });
    await expect(t.call(IPC.dsDownload, "h1", "datastore-13", "test")).rejects.toThrow("dossier");
    await expect(t.call(IPC.dsDownload, "h1", "datastore-13", "../x")).rejects.toThrow("chemin de datastore invalide");
    await expect(t.call(IPC.dsDownload, "h1", "datastore-13", "")).rejects.toThrow("chemin de datastore invalide");
    expect(started).toHaveLength(0);
  });

  it("refuses to start when the host endpoint changes while the dialog is open", async () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ds-up-")), "other");
    fs.writeFileSync(f, "x");
    const started: unknown[] = [];
    const cfg: { address?: string; started: unknown[]; dialogs?: never } = { started };
    cfg.dialogs = {
      open: async () => {
        cfg.address = "elsewhere";
        return f;
      },
      save: async () => undefined,
    } as never;
    const t = setup([], cfg);
    await expect(t.call(IPC.dsUpload, "h1", "datastore-13", "")).rejects.toThrow("hote modifie pendant l operation");
    expect(started).toHaveLength(0);
    fs.rmSync(path.dirname(f), { recursive: true, force: true });
  });
});
