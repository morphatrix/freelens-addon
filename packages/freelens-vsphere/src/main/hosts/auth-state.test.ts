import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STATE_UNREADABLE } from "../../common/types";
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
    await st.load([]);
    expect(st.get("vc1")).toBeUndefined();
  });

  it("set is visible at once and survives a reload (restart)", async () => {
    const st = new AuthStateStore(file);
    await st.load([]);
    const p = st.set("vc1", { refused: true, message: "identifiants refuses" });
    expect(st.get("vc1")).toEqual({ refused: true, message: "identifiants refuses" });
    await p;
    await st.set("vc2", { refused: false, message: "timeout apres 60000 ms" });
    const again = new AuthStateStore(file);
    await again.load([]);
    expect(again.get("vc1")).toEqual({ refused: true, message: "identifiants refuses" });
    expect(again.get("vc2")).toEqual({ refused: false, message: "timeout apres 60000 ms" });
  });

  it("clear removes the flag, on disk too, and leaves no temp file", async () => {
    const st = new AuthStateStore(file);
    await st.load([]);
    await st.set("vc1", { refused: true, message: "identifiants refuses" });
    await st.clear("vc1");
    expect(st.get("vc1")).toBeUndefined();
    const again = new AuthStateStore(file);
    await again.load([]);
    expect(again.get("vc1")).toBeUndefined();
    expect(await readdir(dir)).toEqual(["auth-state.json"]);
  });

  it("writes in call order", async () => {
    const st = new AuthStateStore(file);
    await st.load([]);
    const ps = [
      st.set("vc1", { refused: true, message: "a" }),
      st.clear("vc1"),
      st.set("vc2", { refused: false, message: "b" }),
    ];
    await Promise.all(ps);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ vc2: { refused: false, message: "b" } });
  });

  it("blocks a host whose entry has an invalid shape, skips an invalid id, and cleans the message", async () => {
    await writeFile(
      file,
      JSON.stringify({
        ok: { refused: false, message: "a\u0007b" },
        bad1: { refused: "yes", message: "x" },
        bad2: "x",
        "": { refused: true, message: "y" },
        long: { refused: true, message: "m".repeat(1000) },
      }),
    );
    const warn = vi.fn();
    const st = new AuthStateStore(file, warn);
    await st.load(["ok", "other"]);
    expect(st.get("ok")).toEqual({ refused: false, message: "a b" });
    expect(st.get("bad1")).toEqual({ refused: false, message: AUTH_STATE_UNREADABLE });
    expect(st.get("bad2")).toEqual({ refused: false, message: AUTH_STATE_UNREADABLE });
    expect(st.get("")).toBeUndefined();
    expect(st.get("other")).toBeUndefined();
    expect(st.get("long")?.message).toHaveLength(300);
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(" ")).not.toContain("yes");
  });

  it.each([
    ["unreadable JSON", "{nope"],
    ["an array root", "[1]"],
    ["a null root", "null"],
    ["a number root", "42"],
  ])("%s blocks every registry host, keeps a .corrupt copy and persists the blocks", async (_, content) => {
    await writeFile(`${file}.corrupt`, "older");
    await writeFile(file, content);
    const warn = vi.fn();
    const st = new AuthStateStore(file, warn);
    await st.load(["vc1", "vc2"]);
    const block = { refused: false, message: AUTH_STATE_UNREADABLE };
    expect(st.get("vc1")).toEqual(block);
    expect(st.get("vc2")).toEqual(block);
    expect(st.get("vc3")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).not.toContain(content);
    expect(await readFile(`${file}.corrupt`, "utf8")).toBe(content);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ vc1: block, vc2: block });
    const again = new AuthStateStore(file);
    await again.load(["vc1", "vc2"]);
    expect(again.get("vc1")).toEqual(block);
    expect((await readdir(dir)).sort()).toEqual(["auth-state.json", "auth-state.json.corrupt"]);
  });

  it("a failed write is reported with a warning that holds no content", async () => {
    const warn = vi.fn();
    const st = new AuthStateStore(join(dir, "f", "auth-state.json"), warn);
    await st.load([]);
    await writeFile(join(dir, "f"), "");
    await expect(st.set("vc1", { refused: true, message: "identifiants refuses" })).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/write failed/);
    expect(warn.mock.calls[0]?.[0]).not.toContain("identifiants");
    await expect(st.clear("vc1")).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
