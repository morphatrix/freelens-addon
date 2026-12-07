import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerStorageHandlers } from "./ipc-storage";

const REF = "session[52cfaaf0-5333-e9e8-21da-97d2f902b71f]5204d5ea-9786-6cc9-61fb-f3edb9aa9ec4";
const RP = (inner: string) =>
  `<RetrievePropertiesExResponse><returnval>${inner}</returnval></RetrievePropertiesExResponse>`;

function setup(vmx: string[] = []) {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  const answer = (b: string): string => {
    if (b.startsWith("<SearchDatastore_Task>")) return `<R><returnval type="Task">${REF}</returnval></R>`;
    if (b.startsWith("<DeleteDatastoreFile_Task>")) return `<R><returnval type="Task">task-7</returnval></R>`;
    if (b.startsWith("<MakeDirectory>")) return "<R/>";
    if (b.includes("<type>Task</type>")) {
      return RP(
        `<objects><obj type="Task">${REF}</obj><propSet><name>info.state</name><val>success</val></propSet>` +
          `<propSet><name>info.result</name><val xsi:type="HostDatastoreBrowserSearchResults"><folderPath>[Datastore]</folderPath>` +
          `<file xsi:type="FolderFileInfo"><path>test</path><fileSize>1</fileSize></file></val></propSet></objects>`,
      );
    }
    if (b.includes("<type>Datastore</type>") && b.includes("<pathSet>vm</pathSet>")) {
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
          `<propSet><name>parent</name><val>group-s6</val></propSet></objects>`,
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
            `<objects><obj type="VirtualMachine">vm-${i + 1}</obj><propSet><name>config.files.vmPathName</name><val>${p}</val></propSet></objects>`,
        )
        .join(""),
    );
  };
  const session = {
    serviceContent: async () => ({ propertyCollector: "pc", fileManager: "FileManager" }),
    sessionKey: () => "k",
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
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  return { call, bodies };
}

describe("storage handlers", () => {
  it("browses with names read from vCenter", async () => {
    const t = setup();
    const r = (await t.call(IPC.dsBrowse, "h1", "datastore-13", "")) as { entries: { kind: string }[] };
    expect(r.entries).toEqual([expect.objectContaining({ name: "test", kind: "folder" })]);
    expect(t.bodies.find((b) => b.startsWith("<SearchDatastore_Task>"))).toContain(
      "<datastorePath>[Datastore]</datastorePath>",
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

  it("refuses to delete a folder holding a registered VM, deletes any other", async () => {
    const t = setup(["[Datastore] test/test.vmx"]);
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "test")).rejects.toThrow("une VM enregistree");
    await expect(t.call(IPC.dsDelete, "h1", "datastore-13", "test/")).rejects.toThrow("une VM enregistree");
    expect(t.bodies.some((b) => b.startsWith("<DeleteDatastoreFile_Task>"))).toBe(false);
    expect(await t.call(IPC.dsDelete, "h1", "datastore-13", "iso/old.iso")).toBe("task-7");
    expect(t.bodies.at(-1)).toContain("<name>[Datastore] iso/old.iso</name>");
  });
});
