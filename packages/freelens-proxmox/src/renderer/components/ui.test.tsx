// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FormActions, FormRow, Gauge, gaugePercent, InfoGrid, ItemRow, ItemTable, StatusPill, UiScope } from "./ui";

afterEach(cleanup);

describe("ui kit", () => {
  it("InfoGrid shows every label with its value", () => {
    render(
      <InfoGrid
        items={[
          { label: "Hôte", value: "esx1" },
          { label: "IP", value: "10.0.0.1" },
        ]}
      />,
    );
    expect(screen.getByText("Hôte")).toBeTruthy();
    expect(screen.getByText("esx1").getAttribute("title")).toBe("esx1");
    expect(screen.getByText("10.0.0.1")).toBeTruthy();
  });

  it("StatusPill shows its label and colors the dot", () => {
    const { container } = render(<StatusPill label="Allumée" color="var(--colorSuccess)" />);
    expect(screen.getByText("Allumée")).toBeTruthy();
    const dot = container.querySelector("span > span") as HTMLElement;
    expect(dot.style.background).toContain("--colorSuccess");
  });

  it("gaugePercent is null unless the usage is known", () => {
    expect(gaugePercent(undefined, 10)).toBeNull();
    expect(gaugePercent(5, undefined)).toBeNull();
    expect(gaugePercent(5, 0)).toBeNull();
    expect(gaugePercent(5, 10)).toBe(50);
    expect(gaugePercent(20, 10)).toBe(100);
  });

  it("Gauge renders only with known usage", () => {
    const { container, rerender } = render(<Gauge used={1} />);
    expect(container.firstChild).toBeNull();
    rerender(<Gauge used={25} total={100} label="CPU" />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    expect(screen.getByText("25 %")).toBeTruthy();
  });

  it("ItemRow keeps its actions beside the main text, with a title and an indent", () => {
    render(
      <ItemTable>
        <ItemRow
          main="Network adapter 1"
          title="full"
          actions={<button type="button">Retirer</button>}
          indent={16}
          testId="r"
        >
          <span>détail</span>
        </ItemRow>
      </ItemTable>,
    );
    expect(screen.getByText("Network adapter 1").getAttribute("title")).toBe("full");
    expect(screen.getByTestId("r").style.paddingLeft).toBe("24px");
    expect(screen.getByText("Retirer")).toBeTruthy();
    expect(screen.getByText("détail")).toBeTruthy();
  });

  it("FormRow labels its field and FormActions groups the buttons", () => {
    render(
      <UiScope>
        <FormRow label="Nom">
          <input />
        </FormRow>
        <FormActions>
          <button type="button">Annuler</button>
          <button type="submit">Valider</button>
        </FormActions>
      </UiScope>,
    );
    expect(screen.getByLabelText("Nom")).toBeTruthy();
    expect(screen.getByText("Valider").parentElement).toBe(screen.getByText("Annuler").parentElement);
  });
});

describe("renderer sources", () => {
  it("no host Button is outlined: it renders as bare text", () => {
    const root = join(__dirname, "..");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n)) files.push(p);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(10);
    const bad = files.filter((f) => /\boutlined\b/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
});
