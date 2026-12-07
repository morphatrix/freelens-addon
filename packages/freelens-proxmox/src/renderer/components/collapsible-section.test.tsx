// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollapsibleSection, SECTIONS_KEY } from "./collapsible-section";

vi.mock("@freelensapp/extensions", () => ({
  Renderer: { Component: { Icon: ({ material }: { material: string }) => <span data-icon={material} /> } },
}));

const mounted = vi.fn();
function Child() {
  mounted();
  return <div>contenu</div>;
}

beforeEach(() => {
  window.localStorage.clear();
  mounted.mockClear();
});
afterEach(cleanup);

describe("CollapsibleSection", () => {
  it("is collapsed by default and mounts nothing", () => {
    render(
      <CollapsibleSection id="a" title="A">
        <Child />
      </CollapsibleSection>,
    );
    expect(screen.getByRole("button", { name: /A/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("contenu")).toBeNull();
    expect(mounted).not.toHaveBeenCalled();
  });

  it("honours defaultOpen", () => {
    render(
      <CollapsibleSection id="a" title="A" defaultOpen>
        <Child />
      </CollapsibleSection>,
    );
    expect(screen.getByText("contenu")).toBeTruthy();
  });

  it("toggles on click and remembers across remount", () => {
    const ui = (
      <CollapsibleSection id="a" title="A">
        <Child />
      </CollapsibleSection>
    );
    const r = render(ui);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("contenu")).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem(SECTIONS_KEY) ?? "{}")).toEqual({ a: true });
    r.unmount();
    render(ui);
    expect(screen.getByText("contenu")).toBeTruthy();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByText("contenu")).toBeNull();
  });

  it("toggles with Enter and Space", () => {
    render(
      <CollapsibleSection id="a" title="A">
        <Child />
      </CollapsibleSection>,
    );
    const b = screen.getByRole("button");
    fireEvent.keyDown(b, { key: "Enter" });
    expect(screen.getByText("contenu")).toBeTruthy();
    fireEvent.keyDown(b, { key: " " });
    expect(screen.queryByText("contenu")).toBeNull();
  });

  it("ignores invalid stored JSON", () => {
    window.localStorage.setItem(SECTIONS_KEY, "{oops");
    render(
      <CollapsibleSection id="a" title="A" defaultOpen>
        <Child />
      </CollapsibleSection>,
    );
    expect(screen.getByText("contenu")).toBeTruthy();
  });
});
