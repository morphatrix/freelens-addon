import { describe, expect, it } from "vitest";
import { parseXml } from "../../common/xml";
import {
  browseDatastore,
  deleteDatastoreFile,
  dsPathOf,
  fetchDatastore,
  holdsRegisteredVm,
  makeDirectory,
  parseSearchResults,
  registeredVmxPaths,
  relPathOf,
  waitTaskResult,
} from "./datastore";

import type { VimCaller } from "./inventory";

const REF = "session[52cfaaf0-5333-e9e8-21da-97d2f902b71f]5204d5ea-9786-6cc9-61fb-f3edb9aa9ec4";

const result = (folder: string, files: string) =>
  `<val xsi:type="HostDatastoreBrowserSearchResults"><datastore type="Datastore">datastore-13</datastore><folderPath>${folder}</folderPath>${files}</val>`;
const file = (type: string | undefined, path: string, size: number) =>
  `<file${type ? ` xsi:type="${type}"` : ""}><path>${path}</path><fileSize>${size}</fileSize><modification>2026-12-06T14:41:45Z</modification></file>`;
const taskResp = (state: string, extra = "") =>
  `<RetrievePropertiesExResponse><returnval><objects><obj type="Task">${REF}</obj>` +
  `<propSet><name>info.state</name><val xsi:type="TaskInfoState">${state}</val></propSet>${extra}</objects></returnval></RetrievePropertiesExResponse>`;
const resultProp = (folder: string, files: string) =>
  `<propSet><name>info.result</name>${result(folder, files)}</propSet>`;

const fake = (answer: (b: string) => string) => {
  const bodies: string[] = [];
  const s: VimCaller = {
    serviceContent: async () => ({ propertyCollector: "pc", fileManager: "FileManager" }) as never,
    sessionKey: () => "k",
    call: async (b: string) => {
      bodies.push(b);
      return parseXml(answer(b));
    },
  };
  return { s, bodies };
};

describe("relPathOf", () => {
  it("accepts the root, folders and a trailing slash", () => {
    expect(relPathOf("", { allowRoot: true })).toBe("");
    expect(relPathOf("test", { allowRoot: true })).toBe("test");
    expect(relPathOf("a b/c d/", { allowRoot: true })).toBe("a b/c d");
  });
  it("refuses forged paths", () => {
    for (const bad of [
      "..",
      "a/../b",
      "a/./b",
      "/a",
      "a//b",
      "[other] x",
      "a\\b",
      "a\u0000b",
      "a\nb",
      "x".repeat(256),
      3,
      null,
    ]) {
      expect(() => relPathOf(bad, { allowRoot: true })).toThrow("chemin de datastore invalide");
    }
    expect(() => relPathOf("", { allowRoot: false })).toThrow("chemin de datastore invalide");
    expect(() => relPathOf("/", { allowRoot: false })).toThrow("chemin de datastore invalide");
  });
  it("builds the vSphere form", () => {
    expect(dsPathOf("Datastore", "")).toBe("[Datastore]");
    expect(dsPathOf("Datastore", "test/a")).toBe("[Datastore] test/a");
  });
});

describe("parseSearchResults", () => {
  it("maps the kinds measured on the lab", () => {
    const files = [
      file("VmConfigFileInfo", "test.vmx", 3591),
      file("VmDiskFileInfo", "test.vmdk", 10737418240),
      file("VmNvramFileInfo", "test.nvram", 8684),
      file("VmLogFileInfo", "vmware.log", 192339),
      file(undefined, "test.vmsd", 0),
      file(undefined, "boot.ISO", 5),
    ].join("");
    const node = parseXml(`<x>${result("[Datastore] test/", files)}</x>`).children[0];
    const r = parseSearchResults(node, "test");
    expect(r.truncated).toBe(false);
    expect(r.entries.map((e) => [e.name, e.path, e.kind, e.size])).toEqual([
      ["test.vmx", "test/test.vmx", "vmx", 3591],
      ["test.vmdk", "test/test.vmdk", "vmdk", 10737418240],
      ["test.nvram", "test/test.nvram", "other", 8684],
      ["vmware.log", "test/vmware.log", "other", 192339],
      ["test.vmsd", "test/test.vmsd", "file", 0],
      ["boot.ISO", "test/boot.ISO", "iso", 5],
    ]);
    expect(r.entries[0].modified).toBe("2026-12-06T14:41:45Z");
  });
  it("maps folders at the root, without size", () => {
    const node = parseXml(`<x>${result("[Datastore]", file("FolderFileInfo", "iso", 73728))}</x>`).children[0];
    expect(parseSearchResults(node, "").entries).toEqual([
      { name: "iso", path: "iso", kind: "folder", modified: "2026-12-06T14:41:45Z" },
    ]);
  });
  it("truncates at 2000, skips names with a slash, and tolerates no result", () => {
    const many =
      Array.from({ length: 2005 }, (_, i) => file(undefined, `f${i}`, 1)).join("") + file(undefined, "a/b", 1);
    const r = parseSearchResults(parseXml(`<x>${result("[D]", many)}</x>`).children[0], "");
    expect(r.entries).toHaveLength(2000);
    expect(r.truncated).toBe(true);
    expect(parseSearchResults(undefined, "")).toEqual({ entries: [], truncated: false });
  });
});

describe("fetchDatastore", () => {
  const props = (name: string, parent: string) =>
    `<RetrievePropertiesExResponse><returnval><objects><obj type="Datastore">datastore-13</obj>` +
    `<propSet><name>name</name><val xsi:type="xsd:string">${name}</val></propSet>` +
    `<propSet><name>browser</name><val type="HostDatastoreBrowser" xsi:type="ManagedObjectReference">datastoreBrowser-datastore-13</val></propSet>` +
    `<propSet><name>parent</name><val type="Folder" xsi:type="ManagedObjectReference">${parent}</val></propSet>` +
    `</objects></returnval></RetrievePropertiesExResponse>`;
  const folder = (parent: string, type: string) =>
    `<RetrievePropertiesExResponse><returnval><objects><obj type="Folder">group-s6</obj>` +
    `<propSet><name>parent</name><val type="${type}" xsi:type="ManagedObjectReference">${parent}</val></propSet></objects></returnval></RetrievePropertiesExResponse>`;

  it("reads name, browser and walks up to the datacenter", async () => {
    const { s, bodies } = fake((b) =>
      b.includes("<type>Datastore</type>") ? props("Datastore", "group-s6") : folder("datacenter-3", "Datacenter"),
    );
    expect(await fetchDatastore(s, "datastore-13")).toEqual({
      name: "Datastore",
      browser: "datastoreBrowser-datastore-13",
      datacenter: "datacenter-3",
    });
    expect(bodies).toHaveLength(2);
  });
  it("refuses a bad id without a call, and a folder chain without datacenter", async () => {
    const { s, bodies } = fake(() => props("D", "group-s6"));
    await expect(fetchDatastore(s, "vm-1")).rejects.toThrow("identifiant de datastore invalide");
    await expect(fetchDatastore(s, "../x")).rejects.toThrow("identifiant de datastore invalide");
    expect(bodies).toHaveLength(0);
    const f = fake((b) =>
      b.includes("<type>Datastore</type>") ? props("D", "group-s6") : folder("host-1", "HostSystem"),
    );
    await expect(fetchDatastore(f.s, "datastore-13")).rejects.toThrow("datacenter du datastore introuvable");
  });
});

describe("browseDatastore and waitTaskResult", () => {
  const ds = { name: "Datastore", browser: "datastoreBrowser-datastore-13", datacenter: "datacenter-3" };
  const quick = { intervalMs: 1, timeoutMs: 50 };

  it("sends the search body and polls until success", async () => {
    let polls = 0;
    const { s, bodies } = fake((b) => {
      if (b.startsWith("<SearchDatastore_Task>")) return `<R><returnval type="Task">${REF}</returnval></R>`;
      return ++polls < 3
        ? taskResp("running")
        : taskResp("success", resultProp("[Datastore] test/", file("VmConfigFileInfo", "test.vmx", 1)));
    });
    const r = await browseDatastore(s, ds, "test", quick);
    expect(bodies[0]).toBe(
      `<SearchDatastore_Task><_this type="HostDatastoreBrowser">datastoreBrowser-datastore-13</_this>` +
        `<datastorePath>[Datastore] test</datastorePath><searchSpec><details><fileType>true</fileType><fileSize>true</fileSize>` +
        `<fileOwner>false</fileOwner><modification>true</modification></details><sortFoldersFirst>true</sortFoldersFirst></searchSpec></SearchDatastore_Task>`,
    );
    expect(polls).toBe(3);
    expect(r.entries[0]).toMatchObject({ name: "test.vmx", kind: "vmx", path: "test/test.vmx" });
  });
  it("escapes the datastore path and uses the bare name at the root", async () => {
    const { s, bodies } = fake((b) =>
      b.startsWith("<SearchDatastore_Task>") ? `<R><returnval type="Task">${REF}</returnval></R>` : taskResp("success"),
    );
    await browseDatastore(s, { ...ds, name: "a&b" }, "x<y", quick);
    expect(bodies[0]).toContain("<datastorePath>[a&amp;b] x&lt;y</datastorePath>");
    await browseDatastore(s, ds, "", quick);
    expect(bodies.filter((b) => b.startsWith("<Search"))[1]).toContain("<datastorePath>[Datastore]</datastorePath>");
  });
  it("reports a task error and a timeout", async () => {
    const err = fake(() =>
      taskResp(
        "error",
        `<propSet><name>info.error</name><val xsi:type="LocalizedMethodFault"><fault xsi:type="FileNotFound"/><localizedMessage>File [Datastore] x was not found</localizedMessage></val></propSet>`,
      ),
    );
    await expect(waitTaskResult(err.s, REF, quick)).rejects.toThrow("echec vCenter: File [Datastore] x was not found");
    const slow = fake(() => taskResp("running"));
    await expect(waitTaskResult(slow.s, REF, quick)).rejects.toThrow("delai depasse");
    await expect(waitTaskResult(slow.s, "../x", quick)).rejects.toThrow("identifiant de tache invalide");
  });
  it("refuses an unexpected search reply", async () => {
    const { s } = fake(() => `<R><returnval>nope</returnval></R>`);
    await expect(browseDatastore(s, ds, "", quick)).rejects.toThrow("reponse inattendue");
  });
});

describe("file manager", () => {
  const ds = { name: "Datastore", browser: "b", datacenter: "datacenter-3" };
  it("builds MakeDirectory without parents", async () => {
    const { s, bodies } = fake(() => "<R/>");
    await makeDirectory(s, ds, "a/b");
    expect(bodies[0]).toBe(
      `<MakeDirectory><_this type="FileManager">FileManager</_this><name>[Datastore] a/b</name>` +
        `<datacenter type="Datacenter">datacenter-3</datacenter><createParentDirectories>false</createParentDirectories></MakeDirectory>`,
    );
  });
  it("builds DeleteDatastoreFile_Task and returns the task", async () => {
    const { s, bodies } = fake(() => `<R><returnval type="Task">task-7</returnval></R>`);
    expect(await deleteDatastoreFile(s, ds, "a")).toBe("task-7");
    expect(bodies[0]).toBe(
      `<DeleteDatastoreFile_Task><_this type="FileManager">FileManager</_this><name>[Datastore] a</name>` +
        `<datacenter type="Datacenter">datacenter-3</datacenter></DeleteDatastoreFile_Task>`,
    );
    const bad = fake(() => "<R/>");
    await expect(deleteDatastoreFile(bad.s, ds, "a")).rejects.toThrow("reponse inattendue");
  });
});

describe("registered VMs", () => {
  it("lists the vmx paths of the VMs of the datastore", async () => {
    const { s, bodies } = fake((b) =>
      b.includes("<type>Datastore</type>")
        ? `<RetrievePropertiesExResponse><returnval><objects><obj type="Datastore">datastore-13</obj><propSet><name>vm</name>` +
          `<val xsi:type="ArrayOfManagedObjectReference"><ManagedObjectReference type="VirtualMachine">vm-14</ManagedObjectReference>` +
          `<ManagedObjectReference type="VirtualMachine">vm-15</ManagedObjectReference></val></propSet></objects></returnval></RetrievePropertiesExResponse>`
        : `<RetrievePropertiesExResponse><returnval>` +
          `<objects><obj type="VirtualMachine">vm-14</obj><propSet><name>config.files.vmPathName</name><val xsi:type="xsd:string">[Datastore] test/test.vmx</val></propSet></objects>` +
          `<objects><obj type="VirtualMachine">vm-15</obj><propSet><name>config.files.vmPathName</name><val xsi:type="xsd:string">[Datastore] other/o.vmx</val></propSet></objects>` +
          `</returnval></RetrievePropertiesExResponse>`,
    );
    expect(await registeredVmxPaths(s, "datastore-13")).toEqual([
      "[Datastore] test/test.vmx",
      "[Datastore] other/o.vmx",
    ]);
    expect(bodies[1]).toContain('<obj type="VirtualMachine">vm-14</obj>');
  });
  it("no VM, no second read", async () => {
    const { s, bodies } = fake(
      () =>
        `<RetrievePropertiesExResponse><returnval><objects><obj type="Datastore">datastore-13</obj></objects></returnval></RetrievePropertiesExResponse>`,
    );
    expect(await registeredVmxPaths(s, "datastore-13")).toEqual([]);
    expect(bodies).toHaveLength(1);
  });
  it("holdsRegisteredVm matches the folder, its parents and the file, not siblings", () => {
    const vmx = ["[Datastore] test/test.vmx", "[Datastore] a/b/c.vmx"];
    expect(holdsRegisteredVm(vmx, "Datastore", "test")).toBe(true);
    expect(holdsRegisteredVm(vmx, "Datastore", "test/test.vmx")).toBe(true);
    expect(holdsRegisteredVm(vmx, "Datastore", "a")).toBe(true);
    expect(holdsRegisteredVm(vmx, "Datastore", "a/b")).toBe(true);
    expect(holdsRegisteredVm(vmx, "Datastore", "tes")).toBe(false);
    expect(holdsRegisteredVm(vmx, "Datastore", "iso")).toBe(false);
    expect(holdsRegisteredVm(vmx, "Other", "test")).toBe(false);
  });
});
