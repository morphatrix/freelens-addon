import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStateStore } from "./auth-state";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vs-auth-"));
  file = join(dir, "auth-state.json");
});

describe("AuthStateStore", () => {
  it("is empty when the file is missing", async () => {
    const st = new AuthStateStore(file);
    await st.load();
    expect(st.get("vc1")).toBeUndefined();
  });

  it("set is visible at once and survives a reload (restart)", async () => {
    const st = new AuthStateStore(file);
    await st.load();
    const p = st.set("vc1", { refused: true, message: "identifiants refuses" });
    expect(st.get("vc1")).toEqual({ refused: true, message: "identifiants refuses" });
    await p;
    await st.set("vc2", { refused: false, message: "timeout apres 60000 ms" });
    const again = new AuthStateStore(file);
    await again.load();
    expect(again.get("vc1")).toEqual({ refused: true, message: "identifiants refuses" });
    expect(again.get("vc2")).toEqual({ refused: false, message: "timeout apres 60000 ms" });
  });

  it("clear removes the flag, on disk too, and leaves no temp file", async () => {
    const st = new AuthStateStore(file);
    await st.load();
    await st.set("vc1", { refused: true, message: "identifiants refuses" });
    await st.clear("vc1");
    expect(st.get("vc1")).toBeUndefined();
    const again = new AuthStateStore(file);
    await again.load();
    expect(again.get("vc1")).toBeUndefined();
    expect(await readdir(dir)).toEqual(["auth-state.json"]);
  });

  it("writes in call order", async () => {
    const st = new AuthStateStore(file);
    await st.load();
    const ps = [
      st.set("vc1", { refused: true, message: "a" }),
      st.clear("vc1"),
      st.set("vc2", { refused: false, message: "b" }),
    ];
    await Promise.all(ps);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ vc2: { refused: false, message: "b" } });
  });

  it("skips invalid entries and cleans the message", async () => {
    await writeFile(
      file,
      JSON.stringify({
        ok: { refused: false, message: "a\u0007b" },
        bad1: { refused: "yes", message: "x" },
        bad2: "x",
        long: { refused: true, message: "m".repeat(1000) },
      }),
    );
    const warn = vi.fn();
    const st = new AuthStateStore(file, warn);
    await st.load();
    expect(st.get("ok")).toEqual({ refused: false, message: "a b" });
    expect(st.get("bad1")).toBeUndefined();
    expect(st.get("bad2")).toBeUndefined();
    expect(st.get("long")?.message).toHaveLength(300);
    expect(warn).toHaveBeenCalled();
  });

  it("a corrupt file is reported and read as empty", async () => {
    await writeFile(file, "{nope");
    const warn = vi.fn();
    const st = new AuthStateStore(file, warn);
    await st.load();
    expect(st.get("vc1")).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});
