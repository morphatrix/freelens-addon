import { describe, expect, it, vi } from "vitest";
import { DOCKER_ENTITY_UID, DockerCategory, dockerEntity, setDockerPageOpener } from "./catalog";

describe("DockerEntity", () => {
  it("is the single workspace entity of the freelens.app group", () => {
    const entity = dockerEntity();
    expect(entity.getId()).toBe(DOCKER_ENTITY_UID);
    expect(entity.getId()).toBe("freelens-docker-workspace");
    expect(entity.apiVersion).toBe("freelens.app/v1alpha1");
    expect(entity.kind).toBe("DockerWorkspace");
    expect(entity.getName()).toBe("Docker");
  });

  it("onRun opens the docker page", () => {
    const open = vi.fn();
    setDockerPageOpener(open);
    dockerEntity().onRun();
    expect(open).toHaveBeenCalledWith("docker");
    setDockerPageOpener(undefined);
  });

  it("its category declares its group, version and kind", () => {
    const category = new DockerCategory();
    const entity = dockerEntity();
    expect(`${category.spec.group}/${category.spec.versions[0]!.name}`).toBe(entity.apiVersion);
    expect(category.spec.names.kind).toBe(entity.kind);
    expect(category.metadata).toEqual({ name: "Docker", icon: "deployed_code" });
  });
});
