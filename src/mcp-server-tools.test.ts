import assert from "node:assert/strict";
import test from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { unaffordableRun } from "./api.js";
import { createServer, type ServeOptions } from "./mcp/server.js";
import { PROXY_VARIABLES } from "./proxy.js";
import { ROUTES, SUBROUTES } from "./run.js";

// Session tools write the profile; keep them off the real ~/.octri.
const configDir = mkdtempSync(join(tmpdir(), "octri-mcp-tools-"));
process.env.OCTRI_CONFIG_DIR = configDir;
test.after(() => rmSync(configDir, { recursive: true, force: true }));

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
  "octri_publish_doc_page",
  "octri_publish_guide",
  "octri_publish_docs_version",
  "octri_unpublish_docs_version",
  "octri_set_default_docs_version",
  "octri_set_docs_domain",
  "octri_init_sdk_repo",
  "octri_upload_monitoring_files",
  "octri_remove_docs_domain",
  "octri_delete_alert",
  "octri_remove_member",
  "octri_revoke_invite",
  "octri_revoke_api_key",
  "octri_disconnect_github",
  "octri_forget_mcp_connection",
];

const CREDENTIAL_TOOLS = [
  "octri_auth_login",
  "octri_auth_logout",
  "octri_auth_token",
  "octri_auth_profiles",
  "octri_get_config",
  "octri_set_config",
  "octri_use_profile",
  "octri_select_project",
  "octri_switch_org",
  "octri_create_api_key",
  "octri_connect_github",
  "octri_reveal_monitoring_token",
  "octri_set_member_role",
  "octri_create_invite",
  "octri_resend_invite",
  "octri_create_mcp_installation",
  "octri_update_mcp_installation",
  "octri_replace_mcp_installation_credential",
  "octri_rotate_mcp_installation_token",
];

/** Every CLI command and the tool that does it. A new command fails the test below until it has one. */
const CLI_TOOLS: Record<string, string> = {
  "auth login": "octri_auth_login",
  "auth logout": "octri_auth_logout",
  "auth whoami": "octri_whoami",
  "auth token": "octri_auth_token",
  "auth profiles": "octri_auth_profiles",
  "config list": "octri_get_config",
  "config set": "octri_set_config",
  "config use": "octri_use_profile",
  "config path": "octri_get_config",
  "projects list": "octri_list_projects",
  "projects show": "octri_get_project",
  "projects create": "octri_create_project",
  "projects use": "octri_select_project",
  "projects current": "octri_whoami",
  "specs list": "octri_list_specs",
  "specs push": "octri_push_spec",
  "specs import": "octri_import_spec_url",
  "specs status": "octri_get_spec_status",
  "specs delete": "octri_delete_spec",
  "specs convert status": "octri_get_converter_status",
  "specs convert import": "octri_import_conversion",
  "specs convert report": "octri_download_conversion_report",
  "sdk languages": "octri_list_languages",
  "sdk operations": "octri_list_operations",
  "sdk validate": "octri_validate_spec",
  "sdk audit": "octri_audit_sdk",
  "sdk audit report": "octri_audit_sdk",
  "sdk audit apply": "octri_apply_audit_finding",
  "sdk audit ignore": "octri_ignore_audit_finding",
  "sdk audit source": "octri_get_spec_source",
  "sdk preview": "octri_preview_sdk",
  "sdk build": "octri_trigger_build",
  "sdk builds": "octri_list_builds",
  "sdk watch": "octri_wait_for_build",
  "sdk artifacts": "octri_list_build_artifacts",
  "sdk download": "octri_fetch_artifacts",
  "sdk retry": "octri_retry_build",
  "sdk publish": "octri_publish_build",
  "sdk repos": "octri_list_sdk_repos",
  "sdk repos list": "octri_list_sdk_repos",
  "sdk repos init": "octri_init_sdk_repo",
  "sdk stats": "octri_get_build_stats",
  "sdk settings get": "octri_get_sdk_settings",
  "sdk settings set": "octri_set_sdk_settings",
  "sdk quickstart list": "octri_get_quickstart",
  "sdk quickstart set": "octri_set_quickstart",
  "sdk quickstart unset": "octri_set_quickstart",
  "lab run": "octri_trigger_build",
  "lab runs": "octri_list_builds",
  "lab pull": "octri_fetch_artifacts",
  "lab files": "octri_list_generated_files",
  "lab cat": "octri_read_generated_file",
  "lab diff": "octri_diff_builds",
  "orgs list": "octri_list_orgs",
  "orgs show": "octri_get_org",
  "orgs usage": "octri_get_org_usage",
  "orgs switch": "octri_switch_org",
  "orgs billing": "octri_get_billing",
  "orgs invoices": "octri_list_invoices",
  "orgs members list": "octri_list_members",
  "orgs members role": "octri_set_member_role",
  "orgs members remove": "octri_remove_member",
  "orgs invites list": "octri_list_invites",
  "orgs invites create": "octri_create_invite",
  "orgs invites resend": "octri_resend_invite",
  "orgs invites revoke": "octri_revoke_invite",
  "keys list": "octri_list_api_keys",
  "keys create": "octri_create_api_key",
  "keys revoke": "octri_revoke_api_key",
  "github status": "octri_get_github_status",
  "github connect": "octri_connect_github",
  "github disconnect": "octri_disconnect_github",
  "github sync": "octri_sync_github_spec",
  "github auto-sync": "octri_set_github_auto_sync",
  "github app": "octri_get_github_app_status",
  "github docs status": "octri_list_github_docs_files",
  "github docs pull": "octri_read_github_docs_files",
  "github docs sync": "octri_set_github_docs_sync",
  "jobs list": "octri_get_job_summary",
  "jobs show": "octri_get_job",
  "monitoring status": "octri_get_monitoring_status",
  "monitoring enable": "octri_set_monitoring_enabled",
  "monitoring disable": "octri_set_monitoring_enabled",
  "monitoring config": "octri_get_monitoring_config",
  "monitoring summary": "octri_monitoring_summary",
  "monitoring issues": "octri_list_issues",
  "monitoring issue": "octri_get_issue",
  "monitoring resolve": "octri_set_issue_status",
  "monitoring ignore": "octri_set_issue_status",
  "monitoring reopen": "octri_set_issue_status",
  "monitoring comment": "octri_comment_on_issue",
  "monitoring logs": "octri_query_logs",
  "monitoring traces": "octri_list_traces",
  "monitoring performance": "octri_monitoring_performance",
  "monitoring releases": "octri_monitoring_releases",
  "monitoring test-event": "octri_send_monitoring_test_event",
  "monitoring incidents list": "octri_list_incidents",
  "monitoring incidents show": "octri_get_incident",
  "monitoring incidents create": "octri_create_incident",
  "monitoring incidents post": "octri_post_incident_update",
  "monitoring incidents resolve": "octri_post_incident_update",
  "monitoring incidents update": "octri_update_incident",
  "monitoring incidents delete": "octri_delete_incident",
  "monitoring announcements list": "octri_list_announcements",
  "monitoring announcements create": "octri_save_announcement",
  "monitoring announcements update": "octri_save_announcement",
  "monitoring announcements delete": "octri_delete_announcement",
  "monitoring slos list": "octri_list_slos",
  "monitoring slos set": "octri_set_slo",
  "monitoring slos delete": "octri_delete_slo",
  "monitoring sourcemaps list": "octri_list_monitoring_artifacts",
  "monitoring sourcemaps upload": "octri_upload_monitoring_files",
  "monitoring sources list": "octri_list_monitoring_artifacts",
  "monitoring sources upload": "octri_upload_monitoring_files",
  "monitoring alerts list": "octri_list_alerts",
  "monitoring alerts create": "octri_create_alert",
  "monitoring alerts delete": "octri_delete_alert",
  "monitoring alerts evaluate": "octri_evaluate_alerts",
  "monitoring checks list": "octri_list_checks",
  "monitoring checks run": "octri_run_check",
  "monitoring checks generate": "octri_generate_checks",
  "docs pages": "octri_list_doc_pages",
  "docs pages list": "octri_list_doc_pages",
  "docs pages generate": "octri_generate_doc_pages",
  "docs pages regenerate": "octri_regenerate_doc_page",
  "docs pages publish": "octri_publish_doc_page",
  "docs pages title": "octri_set_doc_page_title",
  "docs show": "octri_get_doc_page",
  "docs changelog": "octri_list_docs_changelog",
  "docs releases": "octri_list_docs_releases",
  "docs translate": "octri_translate_docs",
  "docs translations status": "octri_translations_status",
  "docs nav show": "octri_get_docs_nav",
  "docs nav set": "octri_set_docs_nav",
  "docs nav publish": "octri_publish_docs_nav",
  "docs theme show": "octri_get_docs_settings",
  "docs theme set": "octri_set_docs_settings",
  "docs seo show": "octri_get_docs_settings",
  "docs seo set": "octri_set_docs_settings",
  "docs socials show": "octri_get_docs_settings",
  "docs socials set": "octri_set_docs_settings",
  "docs feedback show": "octri_get_docs_settings",
  "docs feedback on": "octri_set_docs_settings",
  "docs feedback off": "octri_set_docs_settings",
  "docs feedback set": "octri_set_docs_settings",
  "docs playground show": "octri_get_playground",
  "docs playground set": "octri_set_playground",
  "docs custom-code show": "octri_get_custom_code",
  "docs custom-code set": "octri_set_custom_code",
  "docs guides list": "octri_list_guides",
  "docs guides show": "octri_get_guide",
  "docs guides publish": "octri_publish_guide",
  "docs domain show": "octri_get_docs_domain",
  "docs domain set": "octri_set_docs_domain",
  "docs domain verify": "octri_verify_docs_domain",
  "docs domain remove": "octri_remove_docs_domain",
  "docs versions list": "octri_list_docs_versions",
  "docs versions publish": "octri_publish_docs_version",
  "docs versions unpublish": "octri_unpublish_docs_version",
  "docs versions label": "octri_label_docs_version",
  "docs versions default": "octri_set_default_docs_version",
  "docs redirects list": "octri_list_redirects",
  "docs redirects add": "octri_set_redirects",
  "docs redirects remove": "octri_set_redirects",
  "docs home show": "octri_get_docs_home",
  "docs home set": "octri_set_docs_home",
  "docs home clear": "octri_set_docs_home",
  "docs buttons list": "octri_get_docs_nav",
  "docs buttons add": "octri_set_nav_buttons",
  "docs buttons remove": "octri_set_nav_buttons",
  "docs components list": "octri_list_components",
  "docs components show": "octri_get_component",
  "docs components push": "octri_save_component",
  "docs components remove": "octri_delete_component",
  "docs components built-in": "octri_list_builtin_components",
  "docs endpoints list": "octri_list_draft_endpoints",
  "docs endpoints add": "octri_add_draft_endpoint",
  "docs endpoints remove": "octri_mark_endpoint_deletion",
  "docs endpoints edit": "octri_update_draft_endpoint",
  "docs endpoints discard": "octri_discard_draft_endpoint",
  "docs endpoints publish": "octri_publish_draft_endpoints",
  "mcp tools": "octri_list_mcp_tools",
  "mcp usage": "octri_mcp_usage",
  "mcp calls": "octri_list_mcp_calls",
  "mcp workflows": "octri_list_guide_workflows",
  "mcp plugin": "octri_get_claude_plugin",
  "mcp test": "octri_run_mcp_test",
  "mcp changes": "octri_get_mcp_changes",
  "mcp history": "octri_get_mcp_history",
  "mcp rollback": "octri_rollback_mcp",
  "mcp outages": "octri_get_mcp_outages",
  "mcp permissions list": "octri_get_mcp_permissions",
  "mcp permissions set": "octri_set_mcp_permission",
  "mcp package show": "octri_get_mcp_package",
  "mcp package download": "octri_download_mcp_package",
  "mcp package publish": "octri_publish_mcp_package",
  "mcp score report": "octri_get_mcp_quality",
  "mcp score ignore": "octri_set_mcp_finding_ignored",
  "mcp score restore": "octri_set_mcp_finding_ignored",
  "mcp domain show": "octri_get_mcp_domain",
  "mcp domain set": "octri_set_mcp_domain",
  "mcp domain verify": "octri_verify_mcp_domain",
  "mcp domain remove": "octri_remove_mcp_domain",
  "mcp installations list": "octri_list_mcp_installations",
  "mcp installations create": "octri_create_mcp_installation",
  "mcp installations update": "octri_update_mcp_installation",
  "mcp installations credential": "octri_replace_mcp_installation_credential",
  "mcp installations rotate": "octri_rotate_mcp_installation_token",
  "mcp installations revoke": "octri_revoke_mcp_installation",
  "mcp installations connections": "octri_list_mcp_connections",
  "mcp connections list": "octri_list_mcp_connections",
  "mcp connections revoke": "octri_revoke_mcp_connection",
  "mcp connections mine": "octri_list_mcp_connections",
  "mcp connections forget": "octri_forget_mcp_connection",
  "mcp audit list": "octri_list_mcp_audit",
  "mcp audit export": "octri_export_mcp_audit",
  "webhooks list": "octri_list_webhooks",
  "webhooks events": "octri_list_webhook_events",
  "webhooks create": "octri_create_webhook",
  "webhooks update": "octri_update_webhook",
  "webhooks delete": "octri_delete_webhook",
  "webhooks test": "octri_test_webhook",
  "webhooks deliveries": "octri_list_webhook_deliveries",
};

const ALL_ON: ServeOptions = { allowPublish: true, allowDelete: true, allowCredentials: true };

test("every CLI command has a tool", async () => {
  await withServer(ALL_ON, {}, async (client) => {
    const listed = new Set((await client.listTools()).tools.map((t) => t.name));
    // A bare group ("projects") only runs one of its verbs.
    const commands = [
      ...Object.keys(ROUTES).filter((key) => key.includes(" ")),
      ...Object.entries(SUBROUTES).flatMap(([group, sub]) => Object.keys(sub.actions).map((action) => `${group} ${action}`)),
    ];
    const missing = commands.filter((command) => !listed.has(CLI_TOOLS[command] ?? ""));
    assert.deepEqual(missing, []);
    assert.equal(new Set(listed).size, (await client.listTools()).tools.length, "tool names are unique");
  });
});

test("credential tools need --allow-credentials, even called by name", async () => {
  await withServer(OPEN, {}, async (client, calls) => {
    const listed = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const name of CREDENTIAL_TOOLS) {
      assert.equal(listed.has(name), false, name);
      const result = await call(client, name, { email: "a@example.test", password_env: "HOME", name: "n", key: "apiUrl", value: "http://x", profile: "p", org_id: "o", user_id: "u", role: "admin", invite_id: "i", installation_id: "x", scheme: "bearer", secret_env: "HOME", owner: "o", repo: "r" });
      assert.equal(result.isError, true, name);
      assert.match(result.text, /Restart with --allow-credentials/, name);
    }
    assert.equal(calls.length, 0);
  });
});

test("an installation's secret comes from a named variable and never a literal", async () => {
  process.env.OCTRI_TEST_SECRET = "s3cret";
  await withServer(ALL_ON, { "POST /projects/p1/mcp/installations": { installation: { id: "inst_1" }, token: null } }, async (client, calls) => {
    const literal = await call(client, "octri_create_mcp_installation", { name: "n", scheme: "bearer", secret_env: "sk-live-abc=" });
    assert.equal(literal.isError, true);
    assert.equal(calls.length, 0);

    const ok = await call(client, "octri_create_mcp_installation", { name: "n", scheme: "bearer", secret_env: "OCTRI_TEST_SECRET" });
    assert.equal(ok.isError, false, ok.text);
    assert.deepEqual((calls[0]?.body as { credential: unknown }).credential, { kind: "bearer", token: "s3cret" });
    assert.doesNotMatch(ok.text, /s3cret/);
  });
});

test("the ingest token stays out of get_monitoring_config", async () => {
  await withServer(CLOSED, { "GET /projects/p1/monitoring/sdk-config": { baseUrl: "https://m.test", environment: "prod", token: "ingest-secret" } }, async (client, calls) => {
    const result = await call(client, "octri_get_monitoring_config");
    assert.equal(calls.length, 1, calls[0]?.path);
    assert.doesNotMatch(result.text, /ingest-secret/);
  });
});

test("clearing doc overrides needs --allow-delete; generating does not", async () => {
  await withServer(CLOSED, {}, async (client, calls) => {
    const refused = await call(client, "octri_generate_doc_pages", { clear_overrides: true });
    assert.match(refused.text, /--allow-delete/);
    assert.equal(calls.length, 0);
    await call(client, "octri_generate_doc_pages", {});
    assert.equal(calls.length, 1);
  });
});

test("set_config replaces the session and does not echo the value", async () => {
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ current: "default", profiles: { default: { apiUrl: "https://api.example.test/api/v1" } } }));
  await withServer(ALL_ON, {}, async (client) => {
    const result = await call(client, "octri_set_config", { key: "apiKey", value: "ifk_abc123" });
    assert.equal(result.isError, false, result.text);
    assert.doesNotMatch(result.text, /ifk_abc123/);
    const config = await call(client, "octri_get_config");
    assert.doesNotMatch(config.text, /ifk_abc123/);
    assert.match(config.text, /<stored>/);
  });
});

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

test("create_guide makes a draft without --allow-publish; update_guide needs a field to change", async () => {
  await withServer(CLOSED, { "POST /projects/p1/guides": { guide: { id: "g1" } } }, async (client, calls) => {
    const created = await call(client, "octri_create_guide", { title: "Quickstart", slug: "quickstart", body_mdx: "# Hi" });
    assert.equal(created.isError, false);
    assert.deepEqual(calls[0]?.body, { title: "Quickstart", slug: "quickstart", bodyMdx: "# Hi", published: false });

    const empty = await call(client, "octri_update_guide", { guide_id: "g1" });
    assert.equal(empty.isError, true);
    assert.equal(calls.length, 1);
  });
});

test("create_api_key with project_only scopes the key to the project", async () => {
  await withServer({ ...CLOSED, allowCredentials: true }, { "POST /api-keys": { key: { id: "k1", name: "bot" }, plaintext: "ifk_x" } }, async (client, calls) => {
    await call(client, "octri_create_api_key", { name: "bot", project_only: true });
    assert.deepEqual(calls[0]?.body, { name: "bot", projectId: "p1" });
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

const ESTIMATE = {
  estimate: { locale: "fr", sources: 4, segments: { total: 40, model: 30, memory: 8, verbatim: 2, waitingForPerson: 0 }, words: 900, credits: 2, affordable: true },
};

test("translate_docs returns the estimate and spends nothing until confirm: true", async () => {
  const routes = {
    "POST /projects/p1/translations/estimate": ESTIMATE,
    "POST /projects/p1/translations/jobs": { job: { id: "job_1", state: "queued" }, created: true },
  };
  await withServer(CLOSED, routes, async (client, calls) => {
    const asked = await call(client, "octri_translate_docs", { locale: "fr", scope: "stale" });
    assert.equal(asked.isError, false, asked.text);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST /projects/p1/translations/estimate"]);
    assert.deepEqual(calls[0]?.body, { locale: "fr", scope: "stale" });
    assert.match(asked.text, /"started": false/);

    const run = await call(client, "octri_translate_docs", { locale: "fr", scope: "all", confirm: true });
    assert.equal(run.isError, false, run.text);
    assert.deepEqual(calls.at(-1)?.body, { locale: "fr", scope: "language" });
    assert.equal(calls.at(-1)?.path, "/projects/p1/translations/jobs");

    // Publishing as it goes is a publish: closed without --allow-publish.
    const before = calls.length;
    const publish = await call(client, "octri_translate_docs", { locale: "fr", publish: true, confirm: true });
    assert.equal(publish.isError, true);
    assert.match(publish.text, /--allow-publish/);
    assert.equal(calls.length, before);
  });
});

// Battle test: text the run fills from translation memory, or keeps as
// written (code only), costs nothing but still has to be written. An estimate
// with no model segments was answered "Nothing to translate".
test("translate_docs starts a free run whose text all comes from memory", async () => {
  const routes = {
    "POST /projects/p1/translations/estimate": {
      estimate: { locale: "fr", sources: 2, segments: { total: 5, model: 0, memory: 4, verbatim: 1, waitingForPerson: 0 }, words: 0, credits: 0, affordable: true },
    },
    "POST /projects/p1/translations/jobs": { job: { id: "job_2", state: "queued" }, created: true },
  };
  await withServer(CLOSED, routes, async (client, calls) => {
    const run = await call(client, "octri_translate_docs", { locale: "fr", confirm: true });
    assert.equal(run.isError, false, run.text);
    assert.equal(calls.at(-1)?.path, "/projects/p1/translations/jobs");
    assert.match(run.text, /"started": true/);
  });
});

// Battle test (local stack): the grid has a cell only where an item has a
// translation row in that language. Summing cells alone, a language with one
// page done and a hundred never started read 100% translated, and the pages
// never started were left out of "not done".
// Battle test round 2 (decision 8): a confirmed run the org can't afford was
// started anyway and paused at once. It is refused before starting, saying
// what it needs and what the org has.
test("translate_docs refuses a confirmed run the org can't afford, and starts nothing", async () => {
  const routes = {
    "POST /projects/p1/translations/estimate": {
      estimate: { locale: "fr", sources: 4, segments: { total: 40, model: 30, memory: 8, verbatim: 2, waitingForPerson: 0 }, words: 9000, credits: 18, affordable: false, balance: 5 },
    },
    "POST /projects/p1/translations/jobs": { job: { id: "job_3", state: "queued" }, created: true },
  };
  await withServer(CLOSED, routes, async (client, calls) => {
    const run = await call(client, "octri_translate_docs", { locale: "fr", confirm: true });
    assert.equal(run.isError, true, run.text);
    assert.match(run.text, /18 credits/);
    assert.match(run.text, /has 5/);
    assert.deepEqual(calls.map((c) => c.path), ["/projects/p1/translations/estimate"]);
  });
});

test("unaffordableRun names what the run needs and what the org has", () => {
  const estimate = { locale: "fr", sources: 1, segments: { total: 1, model: 1, memory: 0, verbatim: 0, waitingForPerson: 0 }, words: 600, credits: 2, affordable: false, balance: 1 };
  assert.match(unaffordableRun(estimate) ?? "", /about 2 credits.*has 1/);
  assert.equal(unaffordableRun({ ...estimate, affordable: true }), null);
});

test("translations_status counts the items a language hasn't started", async () => {
  const coverage = {
    coverage: {
      sourceLocale: "en",
      locales: [{ code: "fr", status: "live", readOnly: null }],
      rows: [
        { kind: "guide", sourceId: "g1", label: "Quickstart", cells: { fr: { total: 10, translated: 10, stale: 0, reviewed: 10, hasUnpublishedChanges: false } } },
        { kind: "endpoint", sourceId: "e1", label: "Create a pet", cells: {} },
        // Site settings nobody translated in any language: usually nothing to translate.
        { kind: "site", sourceId: null, label: "Site settings", cells: {} },
      ],
    },
  };
  await withServer(CLOSED, { "GET /projects/p1/translations/coverage": coverage }, async (client) => {
    const result = await call(client, "octri_translations_status");
    assert.equal(result.isError, false, result.text);
    const { languages } = JSON.parse(result.text) as { languages: { code: string; notStarted: number }[] };
    assert.deepEqual(languages.map((l) => [l.code, l.notStarted]), [["fr", 1]]);
  });
});

test("translations_status sums each language across the coverage grid", async () => {
  const coverage = {
    coverage: {
      sourceLocale: "en",
      locales: [{ code: "fr", status: "live", readOnly: null }, { code: "de", status: "draft", readOnly: { code: "LOCALE_READ_ONLY", message: "Over the cap." } }],
      rows: [
        { kind: "guide", sourceId: "g1", label: "Quickstart", cells: { fr: { total: 10, translated: 10, stale: 1, reviewed: 9, hasUnpublishedChanges: true }, de: { total: 10, translated: 0, stale: 0, reviewed: 0, hasUnpublishedChanges: false } } },
        { kind: "nav", sourceId: null, label: "Navigation", cells: { fr: { total: 5, translated: 2, stale: 0, reviewed: 2, hasUnpublishedChanges: false } } },
      ],
    },
  };
  await withServer(CLOSED, { "GET /projects/p1/translations/coverage": coverage }, async (client) => {
    const result = await call(client, "octri_translations_status");
    assert.equal(result.isError, false, result.text);
    const { languages } = JSON.parse(result.text) as { languages: { code: string; total: number; translated: number; stale: number; unpublished: number; readOnly: string | null }[] };
    assert.deepEqual(languages.map((l) => [l.code, l.translated, l.total, l.stale, l.unpublished, l.readOnly]), [
      ["fr", 12, 15, 1, 1, null],
      ["de", 0, 10, 0, 0, "Over the cap."],
    ]);
  });
});

test("octri_wait_for_build waits for repository checks only when asked, within its timeout", async () => {
  const build = {
    id: "b1", version: "1.0.0", languages: ["go"], trigger: "manual", status: "ready",
    createdAt: "2026-12-20T10:00:00.000Z",
    artifacts: [{ languageId: "go", languageName: "Go", status: "ready", readiness: "checks_running" }],
  };
  const routes = { "GET /projects/p1/sdk/builds": { builds: [build], total: 1, page: 1, pageSize: 20 } };
  await withServer({ allowPublish: false, allowDelete: false }, routes, async (client, calls) => {
    const wait = (extra: Record<string, unknown>) =>
      client.callTool({ name: "octri_wait_for_build", arguments: { build_id: "b1", ...extra } });

    const plain = await wait({});
    assert.notEqual(plain.isError, true);
    const withoutChecks = calls.length;

    const startedAt = Date.now();
    const checked = await wait({ wait_for_checks: true, timeout_seconds: 1 });
    assert.notEqual(checked.isError, true);
    assert.match(JSON.stringify(checked.content), /checks_running/);
    assert.ok(Date.now() - startedAt >= 900, "returned before its timeout while checks were running");
    assert.ok(Date.now() - startedAt < 5_000, "waited past its timeout");
    assert.ok(calls.length - withoutChecks >= withoutChecks);
  });
});
