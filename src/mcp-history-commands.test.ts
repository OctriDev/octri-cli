import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parse } from "./args.js";
import { OctriClient } from "./client.js";
import { diffSummary, mcpHistory, mcpRollback } from "./commands/mcp-history.js";
import { PROXY_VARIABLES } from "./proxy.js";
import { configureOutput } from "./ui/output.js";

import type { McpHistory, McpRollbackPreview, McpRollbackResult, McpSnapshotDiff } from "./api.js";
import type { Context } from "./context.js";

// `octri mcp history` and `octri mcp rollback`: the same history and rollback
// the MCP page has, against a stubbed API.

for (const name of PROXY_VARIABLES) delete process.env[name];
configureOutput({ json: false, quiet: true, plain: true });

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

async function withApi(routes: Record<string, unknown>, run: (calls: Call[]) => Promise<void>, raw: Record<string, Uint8Array> = {}): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const call: Call = {
      method: init?.method ?? "GET",
      path,
      query: url.searchParams,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    const bytes = raw[`${call.method} ${path}`];
    if (bytes !== undefined) {
      return new Response(bytes, { status: 200, headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="pets-mcp-1.0.0.zip"' } });
    }
    const route = routes[`${call.method} ${path}`];
    if (route === undefined) {
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: `unstubbed ${call.method} ${path}` } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(route), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function context(argv: string[]): Context {
  const settings = {
    profile: "test",
    apiUrl: "https://api.example.test/api/v1",
    accessToken: "token",
    refreshToken: undefined,
    apiKey: undefined,
    defaultProject: "p1",
    defaultLanguages: [],
  };
  return { args: parse(argv), settings, client: new OctriClient(settings, false), projectId: () => "p1" };
}

const none = { added: [], removed: [], changed: [] };
const DIFF: McpSnapshotDiff = {
  tools: { added: [], removed: ["pets_delete"], changed: ["pets_get"] },
  prompts: none,
  resources: none,
  settings: ["Tool listing"],
};

const HISTORY: McpHistory = {
  revision: 3,
  hasMore: false,
  keep: { publishes: 50, days: 365 },
  entries: [
    { seq: 3, at: "2026-12-16T10:00:00.000Z", by: "owner@octri.test", trigger: "rollback", restoredFrom: 1, revision: 3, counts: { tools: 3, prompts: 0, resources: 0 }, diff: DIFF, sourcesChanged: { docs: false, sdkRelease: false, signIn: false }, current: true },
    { seq: 2, at: "2026-12-15T10:00:00.000Z", by: "owner@octri.test", trigger: "publish", revision: 2, counts: { tools: 2, prompts: 0, resources: 0 }, diff: DIFF, sourcesChanged: { docs: true, sdkRelease: false, signIn: false }, current: false },
  ],
};

const PREVIEW: McpRollbackPreview = {
  seq: 1,
  revision: 3,
  fromLive: DIFF,
  fromSnapshot: { ...DIFF, settings: [] },
  sourcesChanged: { docs: true, sdkRelease: false, signIn: false },
  republish: { npm: true, pypi: false },
};

const RESULT: McpRollbackResult = {
  seq: 4,
  restoredFrom: 1,
  revision: 4,
  tools: 3,
  sourcesChanged: { docs: true, sdkRelease: false, signIn: false },
  fromSnapshot: { ...DIFF, settings: [] },
  packages: [{ registry: "npm", status: "publishing", version: "1.0.3" }],
};

test("a history row says what changed in a few words", () => {
  assert.equal(diffSummary(null), "first kept");
  assert.equal(diffSummary(DIFF), "tools -1 ~1 · Tool listing");
  assert.equal(diffSummary({ tools: none, prompts: none, resources: none, settings: [] }), "no change");
});

test("mcp history lists the publishes, paged with --limit and --before", async () => {
  await withApi({ "GET /projects/p1/mcp/history": HISTORY }, async (calls) => {
    await mcpHistory(context(["mcp", "history", "--limit", "5", "--before", "9"]));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.query.get("limit"), "5");
    assert.equal(calls[0]?.query.get("before"), "9");
  });
});

test("mcp history <seq> shows one publish with its rebuilt targets, and --download saves one", async () => {
  const artifacts = { seq: 2, artifacts: [{ target: "npm", fileName: "pets-mcp-1.0.0.zip", size: 3, sha256: "abc" }] };
  await withApi({ "GET /projects/p1/mcp/history": HISTORY, "GET /projects/p1/mcp/history/2/artifacts": artifacts }, async (calls) => {
    await mcpHistory(context(["mcp", "history", "2"]));
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}?${c.query.toString()}`).sort(), [
      "GET /projects/p1/mcp/history/2/artifacts?",
      "GET /projects/p1/mcp/history?limit=1&before=3",
    ]);
  });

  const out = mkdtempSync(join(tmpdir(), "octri-history-"));
  const zip = new Uint8Array([80, 75, 3]);
  await withApi({}, async (calls) => {
    await mcpHistory(context(["mcp", "history", "#2", "--download", "npm", "--out", out]));
    assert.equal(calls[0]?.path, "/projects/p1/mcp/history/2/artifacts/npm");
  }, { "GET /projects/p1/mcp/history/2/artifacts/npm": zip });
  const saved = readFileSync(join(out, "pets-mcp-1.0.0.zip"));
  assert.equal(createHash("sha256").update(saved).digest("hex"), createHash("sha256").update(zip).digest("hex"));

  await assert.rejects(mcpHistory(context(["mcp", "history", "2", "--download", "jar"])), /--download is one of npm, pypi, docker, worker, plugin/);
  await assert.rejects(mcpHistory(context(["mcp", "history", "zero"])), /Usage: octri mcp history/);
});

test("mcp rollback --dry-run previews and changes nothing", async () => {
  await withApi({ "GET /projects/p1/mcp/history/1/preview": PREVIEW }, async (calls) => {
    await mcpRollback(context(["mcp", "rollback", "1", "--dry-run"]));
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });
});

test("mcp rollback --yes rolls back against the revision the preview saw, republishing where asked", async () => {
  await withApi(
    { "GET /projects/p1/mcp/history/1/preview": PREVIEW, "POST /projects/p1/mcp/history/1/rollback": RESULT },
    async (calls) => {
      await mcpRollback(context(["mcp", "rollback", "1", "--yes", "--republish", "npm"]));
      assert.equal(calls[1]?.method, "POST");
      assert.deepEqual(calls[1]?.body, { revision: 3, republish: { npm: true, pypi: false } });
    },
  );
  await assert.rejects(mcpRollback(context(["mcp", "rollback", "1", "--republish", "maven"])), /--republish takes npm, pypi or both/);
  await assert.rejects(mcpRollback(context(["mcp", "rollback"])), /Usage: octri mcp rollback/);
});

test("mcp rollback without --yes and without a terminal refuses rather than guessing", async () => {
  await withApi({ "GET /projects/p1/mcp/history/1/preview": PREVIEW }, async (calls) => {
    await assert.rejects(mcpRollback(context(["mcp", "rollback", "1"])));
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });
});
