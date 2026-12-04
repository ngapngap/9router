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

const DISALLOWED_JOB_ENV_CONTEXT_FIELDS = new Set([
  "env",
  "if",
  "runs-on",
  "concurrency",
  "strategy",
]);

function hasEnvContextReference(text) {
  const exprRegex = /\$\{\{([\s\S]*?)\}\}/g;
  let match;
  while ((match = exprRegex.exec(text)) !== null) {
    const withoutStrings = match[1].replace(/'(?:\\'|[^'])*'/g, "''");
    if (/\benv\./.test(withoutStrings)) {
      return true;
    }
  }
  return false;
}

function findDisallowedEnvContextUsages(yamlContent) {
  const lines = yamlContent.split(/\r?\n/);
  const violations = [];

  let topSection = null;
  let jobIndent = null;
  let currentJob = null;
  let jobPropIndent = null;
  let currentJobProp = null;
  let blockScalarBaseIndent = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = rawLine.match(/^(\s*)/)[1].length;

    if (blockScalarBaseIndent !== null) {
      if (indent > blockScalarBaseIndent) {
        continue;
      }
      blockScalarBaseIndent = null;
    }

    if (indent === 0) {
      const topMatch = rawLine.match(/^([A-Za-z0-9_-]+):(.*)$/);
      topSection = topMatch ? topMatch[1] : null;
      jobIndent = null;
      currentJob = null;
      jobPropIndent = null;
      currentJobProp = null;

      if (topMatch && (topSection === "env" || topSection === "concurrency")) {
        if (hasEnvContextReference(topMatch[2])) {
          violations.push({ line: i + 1, scope: topSection, text: trimmed });
        }
      }
      if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(rawLine)) {
        blockScalarBaseIndent = indent;
      }
      continue;
    }

    if (topSection === "env" || topSection === "concurrency") {
      if (hasEnvContextReference(rawLine)) {
        violations.push({ line: i + 1, scope: topSection, text: trimmed });
      }
      if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(rawLine)) {
        blockScalarBaseIndent = indent;
      }
      continue;
    }

    if (topSection === "jobs") {
      if (jobIndent === null) {
        jobIndent = indent;
      }

      if (indent === jobIndent) {
        const jobMatch = rawLine.match(/^\s*([A-Za-z0-9_-]+):(.*)$/);
        currentJob = jobMatch ? jobMatch[1] : null;
        jobPropIndent = null;
        currentJobProp = null;
        if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(rawLine)) {
          blockScalarBaseIndent = indent;
        }
        continue;
      }

      if (currentJob && indent > jobIndent) {
        if (jobPropIndent === null || indent <= jobPropIndent) {
          const propMatch = rawLine.match(/^\s*([A-Za-z0-9_-]+):(.*)$/);
          if (propMatch) {
            jobPropIndent = indent;
            currentJobProp = propMatch[1];
            if (
              DISALLOWED_JOB_ENV_CONTEXT_FIELDS.has(currentJobProp) &&
              hasEnvContextReference(propMatch[2])
            ) {
              violations.push({
                line: i + 1,
                scope: `jobs.${currentJob}.${currentJobProp}`,
                text: trimmed,
              });
            }
          }
        } else if (
          currentJobProp &&
          DISALLOWED_JOB_ENV_CONTEXT_FIELDS.has(currentJobProp) &&
          hasEnvContextReference(rawLine)
        ) {
          violations.push({
            line: i + 1,
            scope: `jobs.${currentJob}.${currentJobProp}`,
            text: trimmed,
          });
        }
      }
    }

    if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(rawLine)) {
      blockScalarBaseIndent = indent;
    }
  }

  return violations;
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
    expect(pushBranchDockerBuildWorkflows).toEqual(["docker-go-canary.yml", "docker-master.yml"]);
  });
});

describe("GD2 docker-go-canary.yml opt-in ARM64 canary policy", () => {
  it("triggers only on test/gd2-* branches plus workflow_dispatch and runs on ubuntu-24.04-arm", () => {
    const canaryPath = path.join(workflowsDir, "docker-go-canary.yml");
    expect(existsSync(canaryPath)).toBe(true);
    const active = stripComments(readWorkflow("docker-go-canary.yml"));
    const branchesBlock = active.match(/on:\r?\n\s+push:\r?\n\s+branches:\r?\n((?:\s+-\s+\S+\r?\n)+)/)?.[1] ?? "";
    const branches = branchesBlock
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*-\s*"?|"?$/g, "").trim())
      .filter(Boolean);

    expect(branches).toEqual(["test/gd2-*"]);
    expect(branches).not.toContain("master");
    expect(branches).not.toContain("slim");
    expect(active).toMatch(/^on:[\s\S]*?^\s+workflow_dispatch:/m);
    expect(active).toMatch(/^\s+runs-on:\s*ubuntu-24\.04-arm\s*$/m);
    expect(active).toMatch(/^\s+file:\s*Dockerfile\.go-canary\s*$/m);
    expect(active).toMatch(/^\s+target:\s*go-canary\s*$/m);
    expect(active).toMatch(/^\s+platforms:\s*linux\/arm64\s*$/m);
  });

  it("never references :latest in non-echo lines, tags gd2-canary-sha-, and runs canary smoke checks", () => {
    const active = stripComments(readWorkflow("docker-go-canary.yml"));
    const nonEchoActive = active
      .split(/\r?\n/)
      .filter((line) => !/^\s*echo\b/.test(line))
      .join("\n");
    expect(nonEchoActive).not.toContain(":latest");
    expect(active).toContain("SHA_TAG: gd2-canary-sha-${{ github.sha }}");
    expect(active).toContain("NINEROUTER_GO_CANARY=1");
    expect(active).toContain("/api/health");
    expect(active).toContain("/internal/health");
    expect(active).toContain("docker stop --time 75");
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

describe("#40 docker-master.yml slim trigger and slim-sha-<sha> tag", () => {
  it("triggers on pushes to both master and slim plus workflow_dispatch, with per-branch concurrency and cache scopes", () => {
    const active = stripComments(readWorkflow("docker-master.yml"));
    const branchesBlock = active.match(/on:\r?\n\s+push:\r?\n\s+branches:\r?\n((?:\s+-\s+\S+\r?\n)+)/)?.[1] ?? "";
    const branches = branchesBlock
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*-\s*/, "").trim())
      .filter(Boolean);

    expect(branches).toEqual(["master", "slim"]);
    expect(active).toMatch(/^on:[\s\S]*?^\s+workflow_dispatch:/m);
    expect(active).toMatch(/^concurrency:\r?\n\s+group:\s*docker-ci-\$\{\{\s*github\.repository\s*\}\}-\$\{\{\s*github\.ref_name\s*\}\}\r?\n\s+cancel-in-progress:\s*false/m);
    expect(active).toContain("cache-from: type=gha,scope=9router-ci-${{ github.ref_name == 'slim' && 'slim-' || '' }}${{ matrix.suffix }}");
    expect(active).toContain("cache-to: type=gha,mode=max,scope=9router-ci-${{ github.ref_name == 'slim' && 'slim-' || '' }}${{ matrix.suffix }}");
  });

  it("hoists branch-aware SHA_TAG to jobs.publish.env and removes step-level sha- overrides", () => {
    const active = stripComments(readWorkflow("docker-master.yml"));
    const publishBlock = active.match(/^  publish:\r?\n([\s\S]*)$/m)?.[1] ?? "";
    const publishEnvMatch = publishBlock.match(/^\s+env:\r?\n([\s\S]*?)(?=^\s+steps:)/m)?.[1] ?? "";

    const shaTagExprLine = publishEnvMatch.match(/^\s+SHA_TAG:\s*(.+)$/m)?.[1]?.trim() ?? "";
    expect(shaTagExprLine).toBe("${{ github.ref_name == 'slim' && 'slim-sha-' || 'sha-' }}${{ github.sha }}");
    expect(publishEnvMatch).not.toMatch(/\$\{\{\s*env\./);
    expect(publishEnvMatch).not.toMatch(/^\s+GHCR_IMAGE:/m);

    // Verify no hardcoded step-level SHA_TAG: sha-${{ github.sha }} remains anywhere
    expect(active).not.toMatch(/^\s+SHA_TAG:\s*sha-\$\{\{\s*github\.sha\s*\}\}/m);

    // Evaluate the exact GHA expression semantics for both branches
    const evalShaTag = (refName, sha) =>
      `${refName === "slim" ? "slim-sha-" : "sha-"}${sha}`;
    expect(evalShaTag("slim", "abc1234")).toBe("slim-sha-abc1234");
    expect(evalShaTag("master", "abc1234")).toBe("sha-abc1234");
  });

  it("enforces GHA context-availability: no ${{ env.* }} in workflow/job env, concurrency, if, runs-on, or strategy across workflows", () => {
    const workflowFiles = listWorkflowFiles();
    expect(workflowFiles.length).toBeGreaterThan(0);

    for (const file of workflowFiles) {
      const violations = findDisallowedEnvContextUsages(readWorkflow(file));
      expect(violations, `${file} contains disallowed env context usage`).toEqual([]);
    }

    // Regression guard: ensure the checker rejects disallowed scopes while permitting steps[*].*
    const badSample = [
      "env:",
      "  TOP_BAD: ${{ env.FOO }}",
      "concurrency:",
      "  group: ${{ env.GROUP }}",
      "jobs:",
      "  publish:",
      "    if: ${{ env.RUN == 'true' }}",
      "    runs-on: ${{ env.RUNNER }}",
      "    env:",
      "      GHCR_IMAGE: ${{ env.GHCR_IMAGE }}",
      "    steps:",
      "      - name: Allowed step env and with",
      "        env:",
      "          OK_VAR: ${{ env.GHCR_IMAGE }}",
      "        with:",
      "          tag: ${{ env.GHCR_IMAGE }}",
      "        run: |",
      "          echo \"${{ env.GHCR_IMAGE }}\"",
    ].join("\n");

    const detectedScopes = findDisallowedEnvContextUsages(badSample).map((v) => v.scope);
    expect(detectedScopes).toEqual([
      "env",
      "concurrency",
      "jobs.publish.if",
      "jobs.publish.runs-on",
      "jobs.publish.env",
    ]);
  });

  it("renders dynamic BRANCH_NAME in Summary without hardcoded (master)", () => {
    const active = stripComments(readWorkflow("docker-master.yml"));
    const summaryBlock = active.match(/- name: Summary\r?\n([\s\S]*)$/m)?.[1] ?? "";

    expect(summaryBlock).toContain("BRANCH_NAME: ${{ github.ref_name }}");
    expect(summaryBlock).toContain("Published Docker images (${BRANCH_NAME})");
    expect(summaryBlock).toContain("untouched by ${BRANCH_NAME} builds");
    expect(summaryBlock).not.toContain("(master)");
  });

  it("enforces cross-workflow invariants: no decolua/ anywhere and :latest tag only in docker-publish.yml", () => {
    const workflowFiles = listWorkflowFiles();
    const latestTaggers = [];

    for (const file of workflowFiles) {
      const content = readWorkflow(file);
      expect(content).not.toContain("decolua/");
      const active = stripComments(content);
      if (/--tag\s+["']?\$\{GHCR_IMAGE\}:latest["']?/.test(active)) {
        latestTaggers.push(file);
      }
    }

    expect(latestTaggers).toEqual(["docker-publish.yml"]);
  });
});
