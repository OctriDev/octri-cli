import assert from "node:assert/strict";
import test from "node:test";

import { parse } from "./args.js";
import { OctriClient } from "./client.js";
import { docsReleases } from "./commands/docs.js";
import { mcpPackageDownload, mcpScoreIgnore } from "./commands/mcp.js";
import {
  mcpAudit,
  mcpConnectionRevoke,
  mcpDomainRemove,
  mcpInstallationCreate,
  mcpInstallationUpdate,
  mcpOutages,
} from "./commands/mcp-hosted.js";
import {
  monitoringIncidentCreate,
  monitoringIncidentResolve,
  monitoringSloSet,
  monitoringSlos,
} from "./commands/monitoring-status.js";
import { monitoringCheckRun } from "./commands/monitoring.js";
import { PROXY_VARIABLES } from "./proxy.js";
import { configureOutput } from "./ui/output.js";

import type { McpInstallation } from "./api.js";
import type { Context } from "./context.js";

// These tests stub the built-in fetch. A proxy variable in the shell running
// them would send requests through undici instead and past the stub.
for (const name of PROXY_VARIABLES) delete process.env[name];

configureOutput({ json: false, quiet: true, plain: true });

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

type Responder = (call: Call) => unknown;

/** Stubs fetch for one test: `routes` maps "METHOD /path" to a JSON body. */
async function withApi(routes: Record<string, Responder | unknown>, run: (calls: Call[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const call: Call = {
      method: init?.method ?? "GET",
      path,
      query: url.searchParams,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const route = routes[`${call.method} ${path}`];
    if (route === undefined) {
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: `unstubbed ${call.method} ${path}` } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    const body = typeof route === "function" ? (route as Responder)(call) : route;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

/** `subroute`: a three-word command whose action word `routeSub` shifts off. */
function context(argv: string[], subroute = true): Context {
  const settings = {
    profile: "test",
    apiUrl: "https://api.example.test/api/v1",
    accessToken: "token",
    refreshToken: undefined,
    apiKey: undefined,
    defaultProject: "p1",
    defaultLanguages: [],
  };
  const args = parse(argv);
  if (subroute) args.positionals.shift();
  return { args, settings, client: new OctriClient(settings, false), projectId: () => "p1" };
}

const INSTALLATION: McpInstallation = {
  id: "inst_1",
  name: "CI bot",
  url: "https://mcp.example.test/mcp",
  scheme: "bearer",
  headerName: null,
  credentialHint: "…abcd",
  access: { token: true, team: false, link: false },
  limits: { readOnly: false, deniedTools: ["deleteUser"], dryRun: false },
  tokenHint: "…wxyz",
  connections: 0,
  createdAt: "2026-11-01T00:00:00.000Z",
  createdByEmail: null,
  lastUsedAt: null,
  keyReplacedAt: null,
  tokenRotatedAt: null,
};

// ─── Arguments ────────────────────────────────────────────────────────────────

test("--read-only and --fail take no value, and their --no- forms read false", () => {
  const args = parse(["mcp", "installations", "update", "--read-only", "inst_1"]);
  assert.equal(args.flags["read-only"], true);
  assert.deepEqual(args.positionals, ["update", "inst_1"]);
  assert.equal(parse(["mcp", "installations", "update", "inst_1", "--no-read-only"]).flags["read-only"], false);
  assert.deepEqual(parse(["mcp", "outages", "--fail", "x"]).positionals, ["x"]);
});

// ─── MCP installations ────────────────────────────────────────────────────────

test("installations create reads the secret from --secret-env and never from a flag value", async () => {
  process.env["OCTRI_TEST_SECRET"] = "s3cret";
  try {
    await withApi({ "POST /projects/p1/mcp/installations": { installation: INSTALLATION, token: "octri_mcp_it_x" } }, async (calls) => {
      await mcpInstallationCreate(
        context(["mcp", "installations", "create", "CI", "bot", "--scheme", "bearer", "--secret-env", "OCTRI_TEST_SECRET", "--access", "token,team", "--deny", "a,b"]),
      );
      assert.deepEqual(calls[0]?.body, {
        name: "CI bot",
        credential: { kind: "bearer", token: "s3cret" },
        access: { token: true, team: true, link: false },
        limits: { readOnly: false, dryRun: false, deniedTools: ["a", "b"] },
      });
    });
  } finally {
    delete process.env["OCTRI_TEST_SECRET"];
  }
});

test("installations create refuses link access without --read-only before reading any secret", async () => {
  await withApi({}, async (calls) => {
    await assert.rejects(
      mcpInstallationCreate(context(["mcp", "installations", "create", "Open", "--scheme", "bearer", "--access", "link"])),
      /only when it is --read-only/,
    );
    await assert.rejects(
      mcpInstallationCreate(context(["mcp", "installations", "create", "X", "--scheme", "oauth"])),
      /--scheme is one of/,
    );
    assert.equal(calls.length, 0);
  });
});

test("installations update sends limits whole, keeping what no flag named", async () => {
  await withApi(
    {
      "GET /projects/p1/mcp/installations": { installations: [INSTALLATION] },
      "PATCH /projects/p1/mcp/installations/inst_1": { installation: INSTALLATION, token: null },
    },
    async (calls) => {
      await mcpInstallationUpdate(context(["mcp", "installations", "update", "inst_1", "--read-only"]));
      const patch = calls.find((c) => c.method === "PATCH");
      assert.deepEqual(patch?.body, { limits: { readOnly: true, dryRun: false, deniedTools: ["deleteUser"] } });
    },
  );
});

// ─── Confirmations ────────────────────────────────────────────────────────────

test("destructive MCP writes do nothing without --yes", async () => {
  await withApi({}, async (calls) => {
    await mcpDomainRemove(context(["mcp", "domain", "remove"]));
    await mcpConnectionRevoke(context(["mcp", "connections", "revoke", "--all"]));
    assert.equal(calls.length, 0);
  });
  await withApi({ "DELETE /projects/p1/mcp/connections": { signedOut: 3 } }, async (calls) => {
    await mcpConnectionRevoke(context(["mcp", "connections", "revoke", "--all", "--yes"]));
    assert.equal(calls[0]?.method, "DELETE");
  });
});

// ─── Audit, outages, score ────────────────────────────────────────────────────

test("mcp audit checks filters first and sends a bare day as its UTC start", async () => {
  await withApi({ "GET /projects/p1/mcp/audit": { entries: [], nextCursor: null, retentionDays: 30 } }, async (calls) => {
    await assert.rejects(mcpAudit(context(["mcp", "audit", "--outcome", "weird"], false)), /--outcome is one of/);
    assert.equal(calls.length, 0);
    await mcpAudit(context(["mcp", "audit", "--outcome", "declined", "--from", "2026-11-01", "--limit", "20"], false));
    assert.equal(calls[0]?.query.get("outcome"), "declined");
    assert.equal(calls[0]?.query.get("from"), "2026-11-01T00:00:00.000Z");
    assert.equal(calls[0]?.query.get("limit"), "20");
  });
});

test("mcp outages --fail exits 1 while a tool is failing or the monitor cannot be reached", async () => {
  const status = {
    state: "down",
    since: null,
    checkedAt: "2026-11-05T00:00:00.000Z",
    nextCheckAt: "2026-11-05T00:01:00.000Z",
    staleAt: "2026-11-05T00:10:00.000Z",
    statusCode: 503,
    reason: "status",
  };
  const overview = (failing: unknown[], state: { connected?: boolean; available?: boolean } = {}) => ({
    enabled: true, connected: true, available: true, monitoredTools: 2, totalTools: 4, apiDown: null, failing, ...state,
  });
  try {
    await withApi({ "GET /projects/p1/mcp/outages": overview([]) }, async () => {
      await mcpOutages(context(["mcp", "outages", "--fail"], false));
      assert.equal(process.exitCode, undefined);
    });
    // No monitoring connected: nothing is checked, so nothing can fail.
    await withApi({ "GET /projects/p1/mcp/outages": overview([], { connected: false, available: false }) }, async () => {
      await mcpOutages(context(["mcp", "outages", "--fail"], false));
      assert.equal(process.exitCode, undefined);
    });
    // Connected but unreachable: unknown is not a pass.
    await withApi({ "GET /projects/p1/mcp/outages": overview([], { available: false }) }, async () => {
      await mcpOutages(context(["mcp", "outages"], false));
      assert.equal(process.exitCode, undefined);
      await mcpOutages(context(["mcp", "outages", "--fail"], false));
      assert.equal(process.exitCode, 1);
    });
    process.exitCode = undefined;
    await withApi({ "GET /projects/p1/mcp/outages": overview([{ tool: "getUser", slug: "get-user", status }]) }, async () => {
      await mcpOutages(context(["mcp", "outages", "--fail"], false));
      assert.equal(process.exitCode, 1);
    });
  } finally {
    process.exitCode = undefined;
  }
});

test("mcp score ignore dismisses by key and nothing else", async () => {
  const report = { score: 8.4, grade: "B" };
  await withApi({ "POST /projects/p1/mcp/quality/ignore": { report, ignored: ["getUser|vague-description"] } }, async (calls) => {
    await mcpScoreIgnore(context(["mcp", "score", "ignore", "getUser|vague-description"]));
    assert.deepEqual(calls[0]?.body, { key: "getUser|vague-description", ignored: true });
    assert.equal(calls.length, 1);
  });
});

test("mcp package download refuses --group off a bundle and an unknown --target", async () => {
  await withApi({}, async (calls) => {
    await assert.rejects(mcpPackageDownload(context(["mcp", "package", "download", "--group", "billing"])), /--target bundle/);
    await assert.rejects(mcpPackageDownload(context(["mcp", "package", "download", "--target", "helm"])), /--target is one of/);
    assert.equal(calls.length, 0);
  });
});

// ─── Status page and SLOs ─────────────────────────────────────────────────────

const INCIDENT = {
  id: "inc_1",
  title: "API down",
  status: "resolved",
  impact: "major",
  affectedCheckIds: [],
  startedAt: "2026-11-05T00:00:00.000Z",
  resolvedAt: "2026-11-05T01:00:00.000Z",
  updates: [],
  createdAt: "2026-11-05T00:00:00.000Z",
  updatedAt: "2026-11-05T01:00:00.000Z",
};

test("incidents create needs a first update, and resolve posts a resolved update", async () => {
  await withApi(
    {
      "POST /projects/p1/monitoring/status-page/incidents": INCIDENT,
      "POST /projects/p1/monitoring/status-page/incidents/inc_1/updates": INCIDENT,
    },
    async (calls) => {
      await assert.rejects(monitoringIncidentCreate(context(["monitoring", "incidents", "create", "API", "down"])), /--message/);
      await assert.rejects(
        monitoringIncidentCreate(context(["monitoring", "incidents", "create", "API", "down", "--message", "x", "--impact", "huge"])),
        /--impact is one of/,
      );
      assert.equal(calls.length, 0);

      await monitoringIncidentCreate(
        context(["monitoring", "incidents", "create", "API", "down", "--message", "Looking into it", "--impact", "major"]),
      );
      assert.deepEqual(calls[0]?.body, { title: "API down", body: "Looking into it", impact: "major" });

      await monitoringIncidentResolve(context(["monitoring", "incidents", "resolve", "inc_1", "Fixed", "upstream"]));
      assert.deepEqual(calls[1]?.body, { body: "Fixed upstream", status: "resolved" });
    },
  );
});

test("slos set takes the error rate as a percent and sends a fraction", async () => {
  await withApi({ "PUT /projects/p1/monitoring/slos": {} }, async (calls) => {
    await assert.rejects(monitoringSloSet(context(["monitoring", "slos", "set", "GET /users"])), /--p95/);
    await monitoringSloSet(context(["monitoring", "slos", "set", "GET /users", "--p95", "300", "--error-rate", "1"]));
    assert.deepEqual(calls[0]?.body, { transaction: "GET /users", maxP95Ms: 300, maxErrorRate: 0.01 });
  });
});

test("slos lists only transactions with a target, and --fail exits 1 on a breach", async () => {
  const stat = { count: 10, errorRate: 0, p50: 100, p95: 500, avgMs: 120 };
  const slo = { maxP95Ms: 300, maxErrorRate: null, latencyBreach: true, errorBreach: false, budgetBurn: null };
  try {
    await withApi(
      {
        "GET /projects/p1/monitoring/performance": {
          transactions: [{ transaction: "GET /users", ...stat, slo }, { transaction: "GET /health", ...stat }],
          nPlusOne: [],
        },
      },
      async () => {
        configureOutput({ json: true, quiet: true, plain: true });
        const printed: string[] = [];
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: string) => (printed.push(String(chunk)), true)) as typeof process.stdout.write;
        try {
          await monitoringSlos(context(["monitoring", "slos", "--fail"], false));
        } finally {
          process.stdout.write = write;
          configureOutput({ json: false, quiet: true, plain: true });
        }
        const output = JSON.parse(printed.join("")) as { slos: { transaction: string }[]; breached: number };
        assert.deepEqual(output.slos.map((s) => s.transaction), ["GET /users"]);
        assert.equal(output.breached, 1);
        assert.equal(process.exitCode, 1);
      },
    );
  } finally {
    process.exitCode = undefined;
  }
});

// ─── Docs releases ────────────────────────────────────────────────────────────

test("docs releases only reads, and --version names a release on the page", async () => {
  const release = { id: "r1", version: "1.2.0", changelog: "", items: [], publishedAt: "2026-11-01T00:00:00.000Z", publishedByName: "Moe" };
  const page = { releases: [release], latest: release, page: 1, limit: 10, total: 1, totalPages: 1 };
  await withApi({ "GET /projects/p1/docs/releases": page }, async (calls) => {
    await docsReleases(context(["docs", "releases", "--version", "1.2.0"], false));
    await assert.rejects(docsReleases(context(["docs", "releases", "--version", "9.9.9"], false)), /No release 9\.9\.9/);
    assert.ok(calls.every((c) => c.method === "GET"));
    assert.equal(calls[0]?.query.get("page"), "1");
  });
});

// ─── Edge cases ───────────────────────────────────────────────────────────────

test("a bare --deny or --checks is refused instead of clearing the list; --deny= clears on purpose", async () => {
  await withApi(
    {
      "GET /projects/p1/mcp/installations": { installations: [INSTALLATION] },
      "PATCH /projects/p1/mcp/installations/inst_1": { installation: INSTALLATION, token: null },
    },
    async (calls) => {
      await assert.rejects(mcpInstallationUpdate(context(["mcp", "installations", "update", "inst_1", "--deny"])), /--deny needs a value/);
      await assert.rejects(
        mcpInstallationUpdate(context(["mcp", "installations", "update", "inst_1", "--deny", "--read-only"])),
        /--deny needs a value/,
      );
      assert.equal(calls.some((c) => c.method === "PATCH"), false);
      await mcpInstallationUpdate(context(["mcp", "installations", "update", "inst_1", "--deny="]));
      assert.deepEqual(calls.find((c) => c.method === "PATCH")?.body, { limits: { readOnly: false, dryRun: false, deniedTools: [] } });
    },
  );
  await withApi({}, async (calls) => {
    await assert.rejects(
      monitoringIncidentCreate(context(["monitoring", "incidents", "create", "Down", "--message", "x", "--checks"])),
      /--checks needs a value/,
    );
    assert.equal(calls.length, 0);
  });
});

test("--secret-env given the secret itself is refused without echoing it", async () => {
  await withApi({}, async (calls) => {
    const leaked = "sk_live_abc123/+=";
    await assert.rejects(
      mcpInstallationCreate(context(["mcp", "installations", "create", "X", "--scheme", "bearer", "--secret-env", leaked])),
      (err: Error) => err.message.includes("variable's name") && !err.message.includes(leaked),
    );
    assert.equal(calls.length, 0);
  });
});

test("mcp audit --to a bare day includes that whole day", async () => {
  await withApi({ "GET /projects/p1/mcp/audit": { entries: [], nextCursor: null, retentionDays: 30 } }, async (calls) => {
    await mcpAudit(context(["mcp", "audit", "--to", "2026-11-05"], false));
    assert.equal(calls[0]?.query.get("to"), "2026-11-05T23:59:59.999Z");
  });
});

test("slos ask the monitor for every transaction it will return, and refuse an unreadable number", async () => {
  await withApi(
    { "GET /projects/p1/monitoring/performance": { transactions: [], nPlusOne: [] } },
    async (calls) => {
      await monitoringSlos(context(["monitoring", "slos"], false));
      assert.equal(calls[0]?.query.get("limit"), "200");
      await assert.rejects(
        monitoringSloSet(context(["monitoring", "slos", "set", "GET /users", "--p95", "fast", "--error-rate", "1"])),
        /--p95 takes a number/,
      );
      assert.equal(calls.length, 1);
    },
  );
});

test("docs releases refuses a page size past the API's cap before asking", async () => {
  await withApi({}, async (calls) => {
    await assert.rejects(docsReleases(context(["docs", "releases", "--limit", "51"], false)), /1 to 50/);
    assert.equal(calls.length, 0);
  });
});

// ─── Synthetic check runs gate CI ─────────────────────────────────────────────

const CHECK_BASE = { method: "GET", url: "https://api.example.test/health", intervalMinutes: 5, timeoutMs: 10000, source: "manual", createdAt: "2026-12-01T00:00:00.000Z" };

test("checks run <id> sets exit code 1 when the check fails, 0 when it passes", async () => {
  const before = process.exitCode;
  try {
    process.exitCode = 0;
    await withApi({ "POST /projects/p1/monitoring/checks/c1/run": { ok: true, statusCode: 200, latencyMs: 12 } }, async () => {
      await monitoringCheckRun(context(["monitoring", "checks", "run", "c1"]));
    });
    assert.equal(process.exitCode, 0);
    await withApi({ "POST /projects/p1/monitoring/checks/c1/run": { ok: false, statusCode: 503, latencyMs: 12, error: "status 503 >= 400" } }, async () => {
      await monitoringCheckRun(context(["monitoring", "checks", "run", "c1"]));
    });
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = before;
  }
});

test("checks run --all runs every enabled check and fails if any one fails", async () => {
  const before = process.exitCode;
  try {
    process.exitCode = 0;
    const checks = {
      items: [
        { ...CHECK_BASE, _id: "c1", name: "health", enabled: true },
        { ...CHECK_BASE, _id: "c2", name: "users", enabled: true },
        { ...CHECK_BASE, _id: "c3", name: "paused", enabled: false },
      ],
    };
    await withApi(
      {
        "GET /projects/p1/monitoring/checks": checks,
        "POST /projects/p1/monitoring/checks/c1/run": { ok: true, statusCode: 200, latencyMs: 9 },
        "POST /projects/p1/monitoring/checks/c2/run": { ok: false, statusCode: 500, latencyMs: 9, error: "status 500 >= 400" },
      },
      async (calls) => {
        await monitoringCheckRun(context(["monitoring", "checks", "run", "--all"]));
        const runs = calls.filter((c) => c.method === "POST").map((c) => c.path);
        assert.deepEqual(runs, ["/projects/p1/monitoring/checks/c1/run", "/projects/p1/monitoring/checks/c2/run"]);
      },
    );
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = before;
  }
});

test("checks run --all fails when the project has no enabled checks", async () => {
  const before = process.exitCode;
  try {
    process.exitCode = 0;
    await withApi(
      { "GET /projects/p1/monitoring/checks": { items: [{ ...CHECK_BASE, _id: "c3", name: "paused", enabled: false }] } },
      async (calls) => {
        await monitoringCheckRun(context(["monitoring", "checks", "run", "--all"]));
        assert.equal(calls.filter((c) => c.method === "POST").length, 0);
      },
    );
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = before;
  }
});
