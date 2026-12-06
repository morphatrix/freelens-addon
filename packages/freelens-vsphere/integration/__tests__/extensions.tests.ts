/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Installs this checkout in place in Freelens dev, runs the vSphere entity of
// the Catalog, and checks that the extension's page shows its empty state.
// The empty state needs a profile without vCenter hosts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appReady, connectApp, installExtension, runVsphereEntity, waitForVspherePage } from "./extension-helpers";

import type { AppSession } from "./extension-helpers";

describe.skipIf(!(await appReady()))("freelens-vsphere integration", () => {
  let session: AppSession | undefined;

  beforeAll(async () => {
    session = await connectApp();
    await installExtension(session, { reinstall: true });
  }, 120 * 1000);

  afterAll(async () => {
    expect((await session?.close()) ?? []).toEqual([]);
  });

  const app = () => {
    if (!session) {
      throw new Error("The app is not connected");
    }

    return session;
  };

  it("installs the extension without errors", () => {
    expect(app().errors()).toEqual([]);
  });

  it("publishes the vSphere entity in the Catalog", async () => {
    expect(await runVsphereEntity(app())).toBe("vSphere");
  });

  it("opens the extension's page and shows the empty state", async () => {
    await waitForVspherePage(app());
    await app()
      .window.getByText("Aucun vCenter", { exact: true })
      .waitFor({ timeout: 60 * 1000 });
  });
});
