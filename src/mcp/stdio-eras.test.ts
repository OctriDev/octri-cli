import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// `octri mcp serve` answers both protocol eras on stdio: a 2025 client that
// sends initialize, and a 2026-07-28 client that probes with server/discover
// and sends each request on its own. These run the built CLI with the official
// client in each mode.

const BIN = fileURLToPath(new URL("../bin.js", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "octri-cli-eras-"));

const apiRequests: string[] = [];
const api = createServer((req, res) => {
  apiRequests.push(`${req.method} ${req.url}`);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ projects: [{ id: "p1", name: "Eras", createdAt: "2026-01-01T00:00:00.000Z" }] }));
});
api.listen(0, "127.0.0.1");
await once(api, "listening");
api.unref();

test.after(() => {
  api.closeAllConnections();
  api.close();
  rmSync(workDir, { recursive: true, force: true });
});

function apiUrl(): string {
  const address = api.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

for (const mode of ["legacy", "auto"] as const) {
  const era = mode === "auto" ? "2026-07-28" : "2025";
  test(`serves a ${era} client over stdio`, { timeout: 20_000 }, async () => {
    const client = new Client({ name: "eras-test", version: "0.0.0" }, { versionNegotiation: { mode } });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [BIN, "mcp", "serve"],
        env: { PATH: process.env["PATH"] ?? "", OCTRI_CONFIG_DIR: workDir, OCTRI_API_KEY: "test-key", OCTRI_API_URL: apiUrl() },
        stderr: "ignore",
      }),
    );

    try {
      const negotiated = client.getNegotiatedProtocolVersion();
      if (mode === "auto") assert.equal(negotiated, "2026-07-28");
      else assert.notEqual(negotiated, "2026-07-28");
      assert.equal(client.getServerVersion()?.name, "octri-cli");

      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "octri_list_projects"));

      const before = apiRequests.length;
      const result = await client.callTool({ name: "octri_list_projects", arguments: {} });
      assert.equal(result.isError, undefined);
      const content = result.content as { type: string; text?: string }[];
      assert.match(content[0]?.text ?? "", /Eras/);
      assert.deepEqual(apiRequests.slice(before), ["GET /api/v1/projects"]);
    } finally {
      await client.close();
    }
  });
}
