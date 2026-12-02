import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workflowsDir = path.join(repoRoot, ".github", "workflows");

function readWorkflow(name) {
  return readFileSync(path.join(workflowsDir, name), "utf8");
}

function stripComments(yaml) {
  return yaml
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

function listWorkflowFiles() {
  return readdirSync(workflowsDir)
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
    .sort();
}

describe("#37 docker-publish.yml GHCR-only policy", () => {
  it("exists and removes all decolua/9router references", () => {
    const publishPath = path.join(workflowsDir, "docker-publish.yml");
    expect(existsSync(publishPath)).toBe(true);
    const content = readWorkflow("docker-publish.yml");
    expect(content).not.toContain("decolua/9router");
    expect(content).not.toContain("decolua/");
  });

  it("sets DOCKERHUB_IMAGE to ghcr.io/ngapngap/9router and disables Docker Hub publish", () => {
    const active = stripComments(readWorkflow("docker-publish.yml"));
    expect(active).toMatch(/^\s*DOCKERHUB_IMAGE:\s*ghcr\.io\/ngapngap\/9router\s*$/m);
    expect(active).toContain("const publishDockerHub = false;");
    expect(active).not.toMatch(/publishDockerHub\s*=\s*process\.env\.REPOSITORY\s*===/);
  });

  it("triggers only on version tags or manual dispatch and gates :latest promotion", () => {
    const active = stripComments(readWorkflow("docker-publish.yml"));
    const onSection = active.match(/^on:\r?\n([\s\S]*?)(?=^\S)/m)?.[1] ?? "";
    expect(onSection).toContain("tags:");
    expect(onSection).toContain('"v*"');
    expect(onSection).toContain("workflow_dispatch:");
    expect(onSection).not.toContain("branches:");
    expect(active).toMatch(/name:\s*Promote verified version to latest[\s\S]*?if:\s*needs\.prepare\.outputs\.promote_latest == 'true'/);
  });
});

describe("#38 duplicate docker-ci.yml removed", () => {
  it("deletes .github/workflows/docker-ci.yml", () => {
    expect(existsSync(path.join(workflowsDir, "docker-ci.yml"))).toBe(false);
  });

  it("leaves no mirror workflow and keeps push-branch build-push-action solely in docker-master.yml", () => {
    const workflowFiles = listWorkflowFiles();
    expect(workflowFiles).not.toContain("docker-ci.yml");

    const pushBranchDockerBuildWorkflows = [];
    for (const file of workflowFiles) {
      const content = readWorkflow(file);
      expect(content).not.toContain("9router-mirror");
      const active = stripComments(content);
      const onSection = active.match(/^on:\r?\n([\s\S]*?)(?=^\S)/m)?.[1] ?? "";
      if (onSection.includes("branches:") && active.includes("docker/build-push-action")) {
        pushBranchDockerBuildWorkflows.push(file);
      }
    }
    expect(pushBranchDockerBuildWorkflows).toEqual(["docker-master.yml"]);
  });
});

describe("#39 docker-master.yml release-only :latest policy", () => {
  it("exists and never tags, inspects, or smoke-tests :latest", () => {
    const masterPath = path.join(workflowsDir, "docker-master.yml");
    expect(existsSync(masterPath)).toBe(true);
    const active = stripComments(readWorkflow("docker-master.yml"));

    expect(active).not.toMatch(/--tag\s+["']?\$\{GHCR_IMAGE\}:latest["']?/);
    expect(active).not.toMatch(/imagetools\s+inspect[^\n]*:latest/);
    const nonEchoActive = active
      .split(/\r?\n/)
      .filter((line) => !/^\s*echo\b/.test(line))
      .join("\n");
    expect(nonEchoActive).not.toContain(":latest");
  });

  it("creates, inspects, and smoke-tests the commit SHA_TAG manifest and notes :latest is untouched", () => {
    const content = readWorkflow("docker-master.yml");
    const active = stripComments(content);

    expect(active).toMatch(/docker buildx imagetools create[\s\S]*?--tag\s+"\$\{GHCR_IMAGE\}:\$\{SHA_TAG\}"/);
    expect(active).toMatch(/docker buildx imagetools inspect --raw "\$\{GHCR_IMAGE\}:\$\{SHA_TAG\}"/);
    expect(active).toMatch(/docker run[\s\S]*?"\$\{GHCR_IMAGE\}:\$\{SHA_TAG\}"/);
    expect(content).toMatch(/\$\{GHCR_IMAGE\}:latest\\?`\s+is untouched/);
  });
});
