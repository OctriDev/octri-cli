import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createServer, type ServeOptions } from "./mcp/server.js";
import { PROXY_VARIABLES } from "./proxy.js";

// These tests stub the built-in fetch. A proxy variable in the shell running
// them would send requests through undici instead and past the stub.
for (const name of PROXY_VARIABLES) delete process.env[name];

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

const SETTINGS = {
  profile: "test",
  apiUrl: "https://api.example.test/api/v1",
  accessToken: "token",
  refreshToken: undefined,
  apiKey: undefined,
  defaultProject: "p1",
  defaultLanguages: [],
};

/** A connected MCP client on a server whose API calls answer from `routes` ("METHOD /path" → JSON). */
async function withServer(
  options: ServeOptions,
  routes: Record<string, unknown>,
  run: (client: Client, calls: Call[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, query: url.searchParams, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const body = routes[`${method} ${path}`];
    return body === undefined
      ? new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: `unstubbed ${method} ${path}` } }), { status: 404 })
      : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = createServer(SETTINGS, options);
  const client = new Client({ name: "tools-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client, calls);
  } finally {
    await client.close();
    globalThis.fetch = original;
  }
}

const OPEN: ServeOptions = { allowPublish: true, allowDelete: true };
const CLOSED: ServeOptions = { allowPublish: false, allowDelete: false };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  return { isError: result.isError === true, text: content[0]?.text ?? "" };
}

const GATED = [
  "octri_create_incident",
  "octri_post_incident_update",
  "octri_update_incident",
  "octri_save_announcement",
  "octri_set_mcp_domain",
  "octri_remove_mcp_domain",
  "octri_revoke_mcp_installation",
  "octri_revoke_mcp_connection",
  "octri_delete_incident",
  "octri_delete_announcement",
  "octri_delete_slo",
];

test("every listed tool has a handler", async () => {
  await withServer(OPEN, {}, async (client) => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const result = await call(client, tool.name);
      assert.doesNotMatch(result.text, /Unknown tool/, tool.name);
    }
  });
});

test("status page writes, domain changes, revokes and deletes need the operator's flags", async () => {
  await withServer(CLOSED, {}, async (client, calls) => {
    const listed = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const name of GATED) assert.equal(listed.has(name), false, name);
    // Called by name anyway, each refuses before any request.
    for (const name of GATED) {
      const result = await call(client, name, { incident_id: "i", announcement_id: "a", title: "t", body: "b", hostname: "h", installation_id: "x", grant_id: "g", transaction: "t" });
      assert.equal(result.isError, true, name);
      assert.match(result.text, /disabled\. Restart with --allow-/, name);
    }
    assert.equal(calls.length, 0);
  });
});

test("restrict_mcp_installation only tightens, and sends nothing when nothing tightens", async () => {
  const installation = {
    id: "inst_1",
    name: "CI",
    limits: { readOnly: true, dryRun: false, deniedTools: ["a"] },
  };
  await withServer(
    CLOSED,
    {
      "GET /projects/p1/mcp/installations": { installations: [installation] },
      "PATCH /projects/p1/mcp/installations/inst_1": { installation, token: null },
    },
    async (client, calls) => {
      const same = await call(client, "octri_restrict_mcp_installation", { installation_id: "inst_1", read_only: false, deny_tools: ["a"] });
      assert.equal(same.isError, false);
      assert.equal(calls.some((c) => c.method === "PATCH"), false);

      await call(client, "octri_restrict_mcp_installation", { installation_id: "inst_1", read_only: false, dry_run: true, deny_tools: ["b"] });
      const patch = calls.find((c) => c.method === "PATCH");
      assert.deepEqual(patch?.body, { limits: { readOnly: true, dryRun: true, deniedTools: ["a", "b"] } });
    },
  );
});

test("set_slo takes the error rate as a fraction and refuses a percent", async () => {
  await withServer(CLOSED, { "PUT /projects/p1/monitoring/slos": {} }, async (client, calls) => {
    const refused = await call(client, "octri_set_slo", { transaction: "GET /users", max_error_rate: 5 });
    assert.equal(refused.isError, true);
    assert.equal(calls.length, 0);
    await call(client, "octri_set_slo", { transaction: "GET /users", max_error_rate: 0.05 });
    assert.deepEqual(calls[0]?.body, { transaction: "GET /users", maxErrorRate: 0.05 });
  });
});

test("list_mcp_audit refuses an unknown outcome and clamps the page size", async () => {
  await withServer(CLOSED, { "GET /projects/p1/mcp/audit": { entries: [], nextCursor: null, retentionDays: 30 } }, async (client, calls) => {
    const refused = await call(client, "octri_list_mcp_audit", { outcome: "weird" });
    assert.equal(refused.isError, true);
    assert.equal(calls.length, 0);
    const ok = await call(client, "octri_list_mcp_audit", { limit: 5000 });
    assert.equal(ok.isError, false);
    assert.equal(calls[0]?.query.get("limit"), "200");
  });
});

test("save_announcement refuses an edit that names no field", async () => {
  await withServer(OPEN, {}, async (client, calls) => {
    const result = await call(client, "octri_save_announcement", { announcement_id: "a1" });
    assert.equal(result.isError, true);
    assert.match(result.text, /Pass a field to change/);
    assert.equal(calls.length, 0);
  });
});

// ─── Ids that would re-target a request ───────────────────────────────────────

test("a project_id that rewrites the path never reaches the API", async () => {
  await withServer(CLOSED, { "POST /projects/p1/mcp/installations/inst_1/token": { token: "secret" } }, async (client, calls) => {
    // The reported exploit: an ungated POST steered onto token rotation, and onto the gated nav publish.
    for (const projectId of ["p1/mcp/installations/inst_1/token#", "p1/nav/publish#", "p1/nav/publish?", "p1/../p2", "%2e%2e"]) {
      const result = await call(client, "octri_verify_mcp_domain", { project_id: projectId });
      assert.equal(result.isError, true, projectId);
      assert.match(result.text, /Invalid project_id/, projectId);
      assert.doesNotMatch(result.text, /secret/, projectId);
    }
    assert.equal(calls.length, 0);
  });
});

test("every *_id argument must be a plain id, whichever tool takes it", async () => {
  await withServer(OPEN, {}, async (client, calls) => {
    const cases: [string, Record<string, unknown>][] = [
      ["octri_list_mcp_connections", { installation_id: "../../nav/publish" }],
      ["octri_revoke_mcp_connection", { grant_id: "g1#" }],
      ["octri_post_incident_update", { incident_id: "i1/../../x", body: "b" }],
      ["octri_test_webhook", { webhook_id: "w1?x" }],
    ];
    for (const [name, args] of cases) {
      const result = await call(client, name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.text, /Invalid \w+_id/, name);
    }
    assert.equal(calls.length, 0);
  });
});

test("real ids still pass: ObjectIds, UUIDs and installation ids", async () => {
  await withServer(
    CLOSED,
    { "GET /projects/65f1a2b3c4d5e6f708192a3b/mcp/installations/inst_abcdefghijklmnopqrstuv/connections": { connections: [] } },
    async (client, calls) => {
      const result = await call(client, "octri_list_mcp_connections", {
        project_id: "65f1a2b3c4d5e6f708192a3b",
        installation_id: "inst_abcdefghijklmnopqrstuv",
      });
      assert.equal(result.isError, false, result.text);
      assert.equal(calls.length, 1);
    },
  );
});

test("an installation's link-access address never reaches the agent", async () => {
  const base = { name: "n", scheme: "bearer", limits: { readOnly: true, dryRun: false, deniedTools: [] } };
  const link = { ...base, id: "inst_linklinklinklinklinkli", url: "https://mcp.example.test/i/inst_linklinklinklinklinkli/mcp", access: { token: false, team: false, link: true } };
  const team = { ...base, id: "inst_teamteamteamteamteamte", url: "https://mcp.example.test/i/inst_teamteamteamteamteamte/mcp", access: { token: false, team: true, link: false } };
  await withServer(
    CLOSED,
    { "GET /projects/p1/mcp/installations": { installations: [link, team] } },
    async (client) => {
      const listed = await call(client, "octri_list_mcp_installations");
      assert.equal(listed.isError, false);
      assert.doesNotMatch(listed.text, /i\/inst_linklinklinklinklinkli\/mcp/);
      // A team installation's address needs a sign-in on top, so it stays.
      assert.match(listed.text, /i\/inst_teamteamteamteamteamte\/mcp/);

      const restricted = await call(client, "octri_restrict_mcp_installation", { installation_id: link.id, read_only: true });
      assert.equal(restricted.isError, false);
      assert.doesNotMatch(restricted.text, /i\/inst_linklinklinklinklinkli\/mcp/);
    },
  );
});
