import { describe, expect, it } from "vitest";
import { clampPanelHeight } from "./console-panel";

describe("clampPanelHeight", () => {
  it("caps at 60 percent of the zone", () => {
    expect(clampPanelHeight(900, 1000)).toBe(600);
  });
  it("keeps 160 px for the list", () => {
    expect(clampPanelHeight(900, 500)).toBe(300);
    expect(clampPanelHeight(900, 600, 100)).toBe(340);
  });
  it("never goes under the minimum", () => {
    expect(clampPanelHeight(10, 1000)).toBe(120);
    expect(clampPanelHeight(300, 200)).toBe(120);
  });
  it("keeps a valid request", () => {
    expect(clampPanelHeight(320, 1000)).toBe(320);
  });
});
