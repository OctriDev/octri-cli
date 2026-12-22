import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { waitForChecks, type Build, type BuildArtifactSummary, type SdkReadiness } from "./api.js";
import { OctriClient } from "./client.js";
import { buildReadiness, readinessLabel } from "./commands/sdk.js";
import { PROXY_VARIABLES } from "./proxy.js";

import type { AddressInfo } from "node:net";

for (const name of PROXY_VARIABLES) delete process.env[name];
process.env.NO_COLOR = "1";
const configDir = mkdtempSync(join(tmpdir(), "octri-ready-"));
test.after(() => rmSync(configDir, { recursive: true, force: true }));

const ANSI = /\u001b\[[0-9;]*m/g;
const plain = (text: string) => text.replace(ANSI, "");
const RUN = "https://github.com/acme/sdk-go/actions/runs/7";

function sdk(
  readiness: SdkReadiness | null | undefined,
  overrides: Partial<BuildArtifactSummary> = {},
): BuildArtifactSummary {
  return {
    languageId: "go",
    languageName: "Go",
    status: "ready",
    ...(readiness === undefined ? {} : { readiness }),
    ...overrides,
  };
}

const failed = sdk("checks_failed", {
  repositoryCheck: {
    state: "failed", commitSha: "abc", staged: true, total: 5, passed: 4, failed: 1,
    blockingFailures: [{ stage: "compile", name: "Compile", message: "", url: null }],
    url: RUN, checkedAt: "2026-12-20T10:00:00.000Z",
  },
});

function build(...artifacts: BuildArtifactSummary[]): Build {
  return {
    id: "build-1", version: "1.0.0", languages: artifacts.map((a) => a.languageId),
    trigger: "manual", status: "ready", createdAt: "2026-12-20T10:00:00.000Z", artifacts,
  };
}

/** A local API that answers each builds request with the next build, then repeats the last. */
async function withApi<T>(
  builds: Build[],
  body: (apiUrl: string) => Promise<T>,
): Promise<{ result: T; requests: number }> {
  let requests = 0;
  const server = createServer((_req, res) => {
    const current = builds[Math.min(requests, builds.length - 1)];
    requests += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ builds: [current], total: 1, page: 1, pageSize: 20 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const result = await body(`http://127.0.0.1:${String(port)}/api/v1`);
    return { result, requests };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Runs the built CLI as a user does: its own process, output and exit code. */
async function octri(builds: Build[], ...args: string[]) {
  const { result, requests } = await withApi(builds, (apiUrl) =>
    new Promise<{ code: number | null; stdout: string; output: string }>((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./bin.js", import.meta.url)), ...args], {
        env: {
          ...process.env, OCTRI_API_URL: apiUrl, OCTRI_API_KEY: "key",
          OCTRI_PROJECT_ID: "project-1", OCTRI_CONFIG_DIR: configDir,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (code) => resolve({ code, stdout, output: plain(stdout + stderr) }));
    }));
  return { ...result, requests };
}

const clientFor = (apiUrl: string) => new OctriClient(
  {
    profile: "test", apiUrl, accessToken: undefined,
    refreshToken: undefined, apiKey: "key", defaultProject: "project-1", defaultLanguages: [],
  },
  false,
);

test("names each state as the dashboard does, and nothing on an older API", () => {
  assert.deepEqual(
    (["ready", "checks_running", "checks_failed", "source_ready", null, undefined] as const).map((r) => plain(readinessLabel(r))),
    ["Ready", "Checks running", "Checks failed", "Source ready", "-", "-"],
  );
  assert.equal(plain(buildReadiness(build(sdk("ready"), sdk("ready")))), "Ready");
  assert.equal(plain(buildReadiness(build(sdk("ready"), sdk("checks_failed"), sdk("ready")))), "Checks failed 1/3");
  assert.equal(plain(buildReadiness(build(sdk(undefined)))), "-");
});

test("sdk builds and artifacts show the state and link a failed run; --json carries the fields", async () => {
  const shown = await octri([build(failed)], "sdk", "builds");
  assert.equal(shown.code, 0, shown.output);
  assert.match(shown.output, /Checks failed/);
  assert.ok(shown.output.includes(`Compile ${RUN}`), shown.output);

  const json = await octri([build(failed)], "sdk", "builds", "--json");
  const [first] = (JSON.parse(json.stdout) as { builds: Build[] }).builds;
  assert.equal(first?.artifacts[0]?.readiness, "checks_failed");
  assert.equal(first?.artifacts[0]?.repositoryCheck?.url, RUN);
});

test("sdk watch ends with the build unless asked to wait for checks", async () => {
  const { code, requests, output } = await octri([build(sdk("checks_running"))], "sdk", "watch", "build-1");
  assert.equal(code, 0, output);
  assert.equal(requests, 2);
});

test("sdk watch --wait-for-checks fails on a failed check, and passes when all passed", async () => {
  const bad = await octri([build(sdk("ready"), failed)], "sdk", "watch", "build-1", "--wait-for-checks");
  assert.equal(bad.code, 1, bad.output);
  assert.ok(bad.output.includes(RUN), bad.output);

  const good = await octri([build(sdk("ready"))], "sdk", "watch", "build-1", "--wait-for-checks");
  assert.equal(good.code, 0, good.output);
});

test("sdk watch --wait-for-checks says so on an API without readiness", async () => {
  const { code, output } = await octri([build(sdk(undefined))], "sdk", "watch", "build-1", "--wait-for-checks");
  assert.equal(code, 1);
  assert.match(output, /does not report repository checks/);
});

test("waits while checks run, through a merge, and stops at the timeout", async () => {
  const wait = (served: Build[], first: Build, options: { intervalMs: number; timeoutMs?: number }) =>
    withApi(served, (apiUrl) => waitForChecks(clientFor(apiUrl), "project-1", first, options));

  const pr = build(sdk("source_ready", { pullRequestUrl: "https://github.com/acme/sdk-go/pull/7" }));
  const merged = await wait([build(sdk("checks_running")), build(sdk("ready"))], pr, { intervalMs: 1 });
  assert.equal(merged.result.artifacts[0]?.readiness, "ready");
  assert.equal(merged.requests, 2);

  const running = build(sdk("checks_running"));
  const late = await wait([running], running, { intervalMs: 5, timeoutMs: 20 });
  assert.equal(late.result.artifacts[0]?.readiness, "checks_running");

  const unlinked = build(sdk("source_ready"));
  assert.equal((await wait([unlinked], unlinked, { intervalMs: 1 })).requests, 0);
});
