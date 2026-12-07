// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VmSearch } from "./vm-search";

import type { SearchEntry, SearchResult } from "../../common/search";
import type { ProxmoxStore } from "../store";

const entry = (hostId: string, name: string, vmid: number): SearchEntry => ({
  hostId,
  id: `qemu/${vmid}`,
  name,
  kind: "qemu",
  node: "pve1",
  vmid,
  status: "running",
});

const result = (hits: SearchEntry[], extra: Partial<SearchResult> = {}): SearchResult => ({
  hits,
  total: hits.length,
  hosts: [],
  ...extra,
});

function fakeStore(searchVms: (q: string) => Promise<SearchResult>) {
  const openSearchHit = vi.fn();
  const store = {
    hosts: [
      { id: "a", name: "Alpha" },
      { id: "b", name: "Beta" },
    ],
    searchVms: vi.fn(searchVms),
    openSearchHit,
  } as unknown as ProxmoxStore;
  return { store, openSearchHit };
}

const type = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("VmSearch", () => {
  it("queries after 150 ms of inactivity", async () => {
    const { store } = fakeStore(async () => result([]));
    render(<VmSearch store={store} />);
    type("web");
    await tick(100);
    expect(store.searchVms).not.toHaveBeenCalled();
    await tick(50);
    expect(store.searchVms).toHaveBeenCalledTimes(1);
    expect(store.searchVms).toHaveBeenCalledWith("web");
  });

  it("shows the state in French", async () => {
    const { store } = fakeStore(async () => result([entry("a", "web01", 100)]));
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    expect(screen.getByText("En marche")).toBeTruthy();
  });

  it("ignores a stale answer", async () => {
    const pending: Record<string, (r: SearchResult) => void> = {};
    const { store } = fakeStore((q) => new Promise((resolve) => (pending[q] = resolve)));
    render(<VmSearch store={store} />);
    type("we");
    await tick(150);
    type("web");
    await tick(150);
    await act(async () => pending.web(result([entry("a", "web-new", 1)])));
    await act(async () => pending.we(result([entry("a", "we-old", 2)])));
    expect(screen.queryByText("we-old")).toBeNull();
    expect(screen.getByRole("option").textContent).toContain("web-new");
  });

  const twoHits = [entry("a", "web1", 1), entry("b", "web2", 2)];

  it("Enter opens the first hit", async () => {
    const { store, openSearchHit } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
    expect(openSearchHit).toHaveBeenLastCalledWith(twoHits[0]);
  });

  it("arrows move the active hit", async () => {
    const { store, openSearchHit } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    const input = screen.getByRole("searchbox");
    type("web");
    await tick(150);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openSearchHit).toHaveBeenLastCalledWith(twoHits[1]);
  });

  it("Escape clears the field and the list", async () => {
    const { store } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    const input = screen.getByRole("searchbox");
    type("web");
    await tick(150);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(input, { key: "Escape" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("a click on a row opens it and empties the field", async () => {
    const { store, openSearchHit } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    fireEvent.mouseDown(screen.getAllByRole("option")[1]);
    expect(openSearchHit).toHaveBeenCalledWith(twoHits[1]);
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  });

  it("an outside click closes the list and focus reopens it", async () => {
    const { store } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    fireEvent.pointerDown(document.body);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    fireEvent.focus(screen.getByRole("searchbox"));
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it("shows Recherche indisponible when the search fails", async () => {
    const { store } = fakeStore(async () => {
      throw new Error("boom");
    });
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    expect(screen.getByText("Recherche indisponible")).toBeTruthy();
  });

  it("ignores Enter while the displayed results are for an older query", async () => {
    const { store, openSearchHit } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    type("web2");
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
    expect(openSearchHit).not.toHaveBeenCalled();
  });

  it("clears the error when the query changes", async () => {
    let fail = true;
    const { store } = fakeStore(async () => {
      if (fail) throw new Error("boom");
      return result(twoHits);
    });
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    expect(screen.getByText("Recherche indisponible")).toBeTruthy();
    fail = false;
    type("web1");
    expect(screen.queryByText("Recherche indisponible")).toBeNull();
  });

  it("typing reopens a closed list", async () => {
    const { store } = fakeStore(async () => result(twoHits));
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    fireEvent.pointerDown(document.body);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    type("web1");
    await tick(150);
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it("shows the footer, unindexed hosts and stale rows", async () => {
    const at = new Date(2026, 11, 7, 9, 5).getTime();
    const hits = [entry("a", "web1", 1)];
    const { store } = fakeStore(async () =>
      result(hits, {
        total: 120,
        hosts: [
          { hostId: "a", indexedAt: at, stale: true },
          { hostId: "b", indexedAt: null, stale: false },
        ],
      }),
    );
    render(<VmSearch store={store} />);
    type("web");
    await tick(150);
    expect(screen.getByText("1 sur 120 résultats")).toBeTruthy();
    expect(screen.getByText("Non indexé : Beta")).toBeTruthy();
    const row = screen.getByRole("option");
    expect(row.textContent).toContain("lu à 09:05");
    expect(row.className).toContain("searchRowStale");
  });
});
