/**
 * `octri mcp serve`: exposes the CLI's whole surface to an AI agent over MCP.
 *
 * Purpose: an agent working on the SDK generator can drive the dashboard through
 * typed tool calls: trigger a build, wait for it, read the emitted files, diff
 * two runs, instead of clicking through the web UI, which costs an order of
 * magnitude more tokens per step and cannot be replayed.
 *
 * Safety posture: reads are unrestricted, mutations are grouped, and the
 * genuinely destructive things (publishing SDKs or the project's MCP package to
 * public registries, a drafted docs IA or a status page post to readers;
 * deleting specs, components, webhooks or incidents; revoking MCP access) are
 * refused unless the operator started the server with `--allow-publish` /
 * `--allow-delete`. Anything that hands an agent a secret, grants access or
 * changes this machine's CLI session (API keys, session tokens, hosted MCP
 * installations, invites, profiles) needs `--allow-credentials`. Without that
 * flag credentials come from the stored profile and the agent never sees them.
 * With it, secrets going in are still named by environment variable, as
 * `--secret-env` does, so they stay out of the conversation.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve as resolvePath, sep } from "node:path";

import { Server, type Tool } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import * as api from "../api.js";
import { extract, safeArtifactFilename } from "../archive.js";
import { completeMfa, login, OctriClient } from "../client.js";
import { profileSummary } from "../commands/auth.js";
import { profilePatch, redactedProfile } from "../commands/config.js";
import {
  cacheDir,
  configPath,
  resolve,
  updateProfile,
  useProfile,
  normalizeApiUrl,
  type Resolved,
} from "../config.js";
import { uploadSourceFiles, uploadSourceMaps } from "../monitoring/upload.js";
import { CLI_VERSION } from "../version.js";

// ─── Options ──────────────────────────────────────────────────────────────────

export interface ServeOptions {
  profile?: string;
  apiUrl?: string;
  project?: string;
  allowPublish: boolean;
  allowDelete: boolean;
  allowCredentials?: boolean;
}

interface ToolContext {
  client: OctriClient;
  settings: Resolved;
  options: ServeOptions;
}

// ─── Schema helpers ───────────────────────────────────────────────────────────

const projectProperty = {
  project_id: {
    type: "string",
    description:
      "Project id. Optional, falls back to the CLI's selected project.",
  },
} as const;

function schema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Tool["inputSchema"] {
  return {
    type: "object",
    properties: { ...projectProperty, ...properties },
    required,
  } as Tool["inputSchema"];
}

// ─── Tool catalogue ───────────────────────────────────────────────────────────

function tools(options: ServeOptions): Tool[] {
  const list: Tool[] = [
    {
      name: "octri_whoami",
      description:
        "The signed-in user, org, plan, API URL and currently selected project. Call this first to confirm which environment the session is pointed at.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_projects",
      description: "All projects in the organisation, with ids.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_specs",
      description: "OpenAPI specs uploaded to a project, newest first.",
      inputSchema: schema({}),
    },
    {
      name: "octri_push_spec",
      description:
        "Upload OpenAPI spec text (JSON or YAML) as the project's new current spec. Returns the created spec id.",
      inputSchema: schema(
        {
          content: { type: "string", description: "Raw spec text." },
        },
        ["content"],
      ),
    },
    {
      name: "octri_import_spec_url",
      description: "Import an OpenAPI spec from a public URL.",
      inputSchema: schema({ url: { type: "string" } }, ["url"]),
    },
    {
      name: "octri_list_languages",
      description:
        "The SDK generator's language catalogue and the preference keys each language accepts.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_operations",
      description:
        "Every operation the parser found in the current spec, with method, path, operationId and deprecation, the list the SDK Studio renders.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_sdk_settings",
      description:
        "The project's persisted SDK Studio settings, per-endpoint overrides, revision, and last published release. The revision is required to write settings back.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_sdk_settings",
      description:
        "Write SDK Studio settings. Pass a full settings object (read it first with octri_get_sdk_settings and modify), plus the revision you read. A stale revision is rejected.",
      inputSchema: schema(
        {
          settings: {
            type: "object",
            description:
              "Complete sdkSettings object. Replaces the stored one.",
          },
          revision: {
            type: "number",
            description: "Revision from octri_get_sdk_settings.",
          },
          version: { type: "string", description: "Optional release version." },
          changelog: { type: "string" },
        },
        ["settings", "revision"],
      ),
    },
    {
      name: "octri_validate_spec",
      description:
        "Run the generator's validator against the project's current spec. Cheap; do this before spending a build.",
      inputSchema: schema({}),
    },
    {
      name: "octri_preview_sdk",
      description:
        "Generate one language WITHOUT spending a build, and return the emitted file paths (and optionally contents). This is the fast loop for generator changes.",
      inputSchema: schema(
        {
          language: { type: "string", description: "Language id, e.g. `go`." },
          include_content: {
            type: "boolean",
            description:
              "Include file contents. Defaults to false (paths only) to keep the response small.",
          },
          path_filter: {
            type: "string",
            description:
              "Only return files whose path contains this substring.",
          },
        },
        ["language"],
      ),
    },
    {
      name: "octri_trigger_build",
      description:
        "Queue an SDK build for one or more languages. Returns a build id immediately; poll with octri_get_build or block with octri_wait_for_build.",
      inputSchema: schema(
        {
          languages: {
            type: "array",
            items: { type: "string" },
            description: 'Language ids, e.g. ["go","rust"].',
          },
          version: { type: "string" },
        },
        ["languages"],
      ),
    },
    {
      name: "octri_list_builds",
      description: "Recent SDK builds with per-language status. `readiness` per language is `ready`, `checks_running`, `checks_failed` or `source_ready`, as the dashboard shows it; `repositoryCheck` has the staging repository's run and failures.",
      inputSchema: schema({ page: { type: "number" } }),
    },
    {
      name: "octri_get_build",
      description:
        "One build's current state, including each language's lifecycle phase and any failure message. `readiness` per language is `ready`, `checks_running`, `checks_failed` or `source_ready`, as the dashboard shows it; `repositoryCheck` has the staging repository's run and failures.",
      inputSchema: schema({ build_id: { type: "string" } }, ["build_id"]),
    },
    {
      name: "octri_wait_for_build",
      description:
        "Block until every language of a build reaches a terminal state, then return the final per-language result. Use after octri_trigger_build. It does not wait for the staging repositories' checks unless `wait_for_checks` is true.",
      inputSchema: schema(
        {
          build_id: { type: "string" },
          timeout_seconds: {
            type: "number",
            description: "Defaults to 1800 (30 minutes).",
          },
          wait_for_checks: {
            type: "boolean",
            description:
              "Also wait, within the same timeout, while a staged SDK's `readiness` is `checks_running`. Off by default.",
          },
        },
        ["build_id"],
      ),
    },
    {
      name: "octri_retry_build",
      description:
        "Re-run only the named languages of an existing build, in place. Omit `languages` to retry exactly the ones that failed.",
      inputSchema: schema(
        {
          build_id: { type: "string" },
          languages: { type: "array", items: { type: "string" } },
        },
        ["build_id"],
      ),
    },
    {
      name: "octri_fetch_artifacts",
      description:
        "Download and extract a build's artifacts into the local cache so their files can be listed and read. Returns per-language file counts and a content fingerprint.",
      inputSchema: schema(
        {
          build_id: { type: "string" },
          languages: { type: "array", items: { type: "string" } },
        },
        ["build_id"],
      ),
    },
    {
      name: "octri_list_generated_files",
      description:
        "List the files of a previously fetched build+language, with sizes. Call octri_fetch_artifacts first.",
      inputSchema: schema(
        {
          build_id: { type: "string" },
          language: { type: "string" },
        },
        ["build_id", "language"],
      ),
    },
    {
      name: "octri_read_generated_file",
      description:
        "Read one generated file from a fetched build. This is how to inspect what the generator actually emitted.",
      inputSchema: schema(
        {
          build_id: { type: "string" },
          language: { type: "string" },
          path: {
            type: "string",
            description: "Path within the language's output tree.",
          },
          max_bytes: { type: "number", description: "Defaults to 200000." },
        },
        ["build_id", "language", "path"],
      ),
    },
    {
      name: "octri_diff_builds",
      description:
        "Compare two fetched builds file-by-file per language: which emitted files were added, removed or changed. The primary way to judge a generator change.",
      inputSchema: schema(
        {
          from_build_id: { type: "string" },
          to_build_id: { type: "string" },
          language: { type: "string" },
        },
        ["from_build_id", "to_build_id"],
      ),
    },
    {
      name: "octri_list_doc_pages",
      description: "Documentation pages generated for the project.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_doc_page",
      description: "One documentation page by slug.",
      inputSchema: schema({ slug: { type: "string" } }, ["slug"]),
    },
    {
      name: "octri_list_mcp_tools",
      description:
        "The MCP tool catalogue this project publishes to its own customers, derived from its SDK config.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_sdk_repos",
      description:
        "Per-language GitHub repositories linked to the project's SDKs.",
      inputSchema: schema({}),
    },
    {
      name: "octri_monitoring_summary",
      description:
        "Production health for the project: event count, error count, error rate and distinct issues over a window. Call this before reading issues. It tells you whether there is anything to look at.",
      inputSchema: schema({
        range: {
          type: "string",
          enum: ["1h", "6h", "24h", "7d", "30d", "90d"],
          description: "Time window. Defaults to 24h.",
        },
      }),
    },
    {
      name: "octri_list_issues",
      description:
        "Grouped production errors, newest first. Each issue has an id usable with octri_get_issue.",
      inputSchema: schema({
        range: { type: "string", enum: ["1h", "6h", "24h", "7d", "30d", "90d"] },
        status: { type: "string", enum: ["unresolved", "resolved", "ignored"] },
        level: { type: "string", enum: ["debug", "info", "warning", "error", "fatal"] },
        limit: { type: "number" },
      }),
    },
    {
      name: "octri_get_issue",
      description:
        "One issue with its stack frames and recent events. A frame with resolved=true was de-minified against an uploaded source map; if none are, the symbols for that release were never uploaded.",
      inputSchema: schema({ issue_id: { type: "string" } }, ["issue_id"]),
    },
    {
      name: "octri_set_issue_status",
      description:
        "Triage an issue: resolve it, ignore it, or reopen it (status `unresolved`).",
      inputSchema: schema(
        {
          issue_id: { type: "string" },
          status: {
            type: "string",
            enum: ["unresolved", "resolved", "ignored"],
          },
        },
        ["issue_id", "status"],
      ),
    },
    {
      name: "octri_query_logs",
      description:
        "Raw production events, unaggregated. Use when an issue's grouped view is not enough, e.g. to see every occurrence across releases.",
      inputSchema: schema({
        range: { type: "string", enum: ["1h", "6h", "24h", "7d", "30d", "90d"] },
        level: { type: "string" },
        query: { type: "string", description: "Free-text match on the message." },
        limit: { type: "number" },
      }),
    },
    {
      name: "octri_monitoring_releases",
      description:
        "Error rate, new issues and regressions per release. This is how you tell whether a deploy made things worse.",
      inputSchema: schema({
        range: { type: "string", enum: ["1h", "6h", "24h", "7d", "30d", "90d"] },
      }),
    },
    {
      name: "octri_monitoring_performance",
      description:
        "Slowest transactions (p50/p95) and suspected N+1 query patterns for the project.",
      inputSchema: schema({
        range: { type: "string", enum: ["1h", "6h", "24h", "7d", "30d", "90d"] },
      }),
    },

    // ── The project's own MCP server ─────────────────────────────────────────
    {
      name: "octri_get_mcp_permissions",
      description:
        "Every operation tool of the project's own MCP server, `off` ones included, with its policy (auto runs unasked, confirm asks the person first, off is not offered) and whether it is destructive. Absent policy means the method's default: auto for GET, confirm otherwise.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_mcp_permission",
      description:
        "Change one tool's permission and publish it to agents immediately. Takes the tool name or endpoint slug from octri_get_mcp_permissions. Fails with a conflict if a teammate published in between: read again and retry.",
      inputSchema: schema(
        {
          tool: { type: "string", description: "Tool name or endpoint slug." },
          policy: { type: "string", enum: ["auto", "confirm", "off"] },
          destructive: {
            type: "boolean",
            description: "Whether a call can destroy or overwrite data.",
          },
        },
        ["tool"],
      ),
    },
    {
      name: "octri_mcp_usage",
      description:
        "How agents used the project's MCP tools: calls per tool split into ok, errors, declined and blocked, with the clients seen.",
      inputSchema: schema({
        days: { type: "number", description: "Window in days. Defaults to 30." },
      }),
    },
    {
      name: "octri_list_mcp_calls",
      description: "The latest individual tool calls agents made, newest first.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_mcp_package",
      description:
        "The packages that ship the project's MCP server under the customer's name: on npm the server itself, on PyPI (`pypi`) a command that connects to the hosted server. Package and command names, the version a publish would use, whether each account is linked, and past releases on both.",
      inputSchema: schema({}),
    },

    // ── Docs IA: redirects, home page, nav buttons ───────────────────────────
    {
      name: "octri_list_redirects",
      description:
        "Docs redirect rules. `redirects` is the working copy (the draft when `pending`), `published` is what readers get. Drafts go live with the docs nav publish.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_redirects",
      description:
        "Replace the drafted redirect list, in order. Read it with octri_list_redirects first and send the whole edited list. A `from` may end in /*, and then its `to` must too. Readers see it after the docs nav is published.",
      inputSchema: schema(
        {
          redirects: {
            type: "array",
            items: {
              type: "object",
              properties: {
                from: { type: "string" },
                to: { type: "string" },
                force: { type: "boolean" },
              },
              required: ["from", "to"],
            },
          },
        },
        ["redirects"],
      ),
    },
    {
      name: "octri_get_docs_home",
      description:
        "Which guide the docs site serves at /, and whether its sidebar is hidden. Drafted like redirects.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_docs_home",
      description:
        "Draft the docs home page: a guide id, or null for no home page. Readers see it after the docs nav is published.",
      inputSchema: schema(
        {
          guide_id: { type: ["string", "null"] },
          hide_sidebar: { type: "boolean" },
        },
        ["guide_id"],
      ),
    },
    {
      name: "octri_set_nav_buttons",
      description:
        "Replace the docs top nav's call-to-action buttons (at most 3). Unlike the rest of the IA they have no draft: they go live on save. A url is http(s), mailto:, or a path starting with /.",
      inputSchema: schema(
        {
          buttons: {
            type: "array",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                url: { type: "string" },
                style: { type: "string", enum: ["plain", "outline", "primary"] },
              },
              required: ["label", "url"],
            },
          },
        },
        ["buttons"],
      ),
    },
    {
      name: "octri_get_docs_nav",
      description:
        "The docs sidebar: tabs, each with its folders (`sections`) and their rows (`items`). The draft when `hasDraft`, otherwise what readers get. Edit this and send it back with octri_set_docs_nav.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_docs_nav",
      description:
        "Draft the whole docs sidebar: every tab, in order, as octri_get_docs_nav returns them. A tab is { label, slug, kind, url, hidden, icon, sections }; a folder is { title, items, subsections, ... }; a row is { type: endpoint|guide|page|link, ref, label, hidden, path }. Nav buttons are not touched. Readers see it after the docs nav is published.",
      inputSchema: schema(
        {
          tabs: { type: "array", items: { type: "object" } },
        },
        ["tabs"],
      ),
    },
    {
      name: "octri_get_docs_settings",
      description:
        "The docs site's appearance (`theme`), `seo`, `socials` links, whether the page feedback widget is on (`feedbackEnabled`), and the page links to the public repository: `suggestEditsEnabled` (pages synced from it open their file in GitHub's editor) and `raiseIssueEnabled` (a new issue naming the page).",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_docs_settings",
      description:
        "Change docs settings. No draft: live on the docs site on save. Each of theme, seo and socials is a partial object with the keys octri_get_docs_settings shows (e.g. theme { primaryColor: \"#ff6a00\", colorScheme: \"dark\", codeTheme: \"nord\" }); keys left out are unchanged. A socials platform set to \"\" is removed, and socials.custom replaces the whole list of { label, url, icon }. Returns the saved settings and any theme or seo keys the API ignored as unknown.",
      inputSchema: schema({
        theme: { type: "object" },
        seo: { type: "object" },
        socials: { type: "object" },
        feedback_enabled: { type: "boolean" },
        suggest_edits_enabled: { type: "boolean" },
        raise_issue_enabled: { type: "boolean" },
      }),
    },
    {
      name: "octri_get_playground",
      description:
        "The docs API playground: on/off, base URL and default auth overrides (\"\" and type \"inherit\" defer to the project's API config), CORS origins, timeout. `effective` is what a request will use.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_playground",
      description:
        "Change the docs API playground. No draft: live on save. Only the fields sent change; default_auth may be partial and is merged onto the saved one.",
      inputSchema: schema({
        enabled: { type: "boolean" },
        base_url: { type: "string", description: "\"\" inherits the project's API base URL." },
        default_auth: {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: ["inherit", "none", "apiKey", "basic", "bearer", "oauth2"],
            },
            header_name: { type: "string" },
          },
        },
        allowed_origins: { type: "array", items: { type: "string" } },
        request_timeout_ms: { type: "number", description: "1000 to 60000." },
      }),
    },
    {
      name: "octri_get_custom_code",
      description:
        "The docs site's custom CSS, <head> HTML and end-of-<body> HTML, and whether they are injected (`enabled`).",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_custom_code",
      description:
        "Change the docs site's custom code. Growth plan and above. No draft: live on save once enabled. Only the fields sent change.",
      inputSchema: schema({
        enabled: { type: "boolean" },
        css: { type: "string" },
        head_html: { type: "string" },
        body_end_html: { type: "string" },
      }),
    },

    // ── Docs: custom components ──────────────────────────────────────────────
    {
      name: "octri_list_components",
      description: "The project's custom docs components, with ids, props and source type.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_component",
      description: "One custom component with its source (MDX, or the stored tree of a visual one).",
      inputSchema: schema({ component: { type: "string", description: "Name or id." } }, ["component"]),
    },
    {
      name: "octri_save_component",
      description:
        "Create or update a custom component by name. A visual component's `source` is its markup alone: one root element, HTML attribute names (class, not className), props as {name}, no imports, exports or function. Set source_type `mdx` for an MDX one. Returns compiler warnings.",
      inputSchema: schema(
        {
          name: { type: "string", description: "PascalCase, e.g. Banner." },
          source: { type: "string" },
          source_type: { type: "string", enum: ["visual", "mdx"] },
          description: { type: "string" },
          custom_css: { type: "string" },
          props: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                type: {
                  type: "string",
                  enum: ["string", "number", "boolean", "color", "node", "select"],
                },
                defaultValue: { type: "string" },
                description: { type: "string" },
                options: { type: "array", items: { type: "string" } },
              },
              required: ["name", "type"],
            },
          },
        },
        ["name", "source"],
      ),
    },

    // ── Draft endpoints ──────────────────────────────────────────────────────
    {
      name: "octri_list_draft_endpoints",
      description:
        "Endpoints added, or marked for removal, that the next publish will write into the spec.",
      inputSchema: schema({}),
    },
    {
      name: "octri_add_draft_endpoint",
      description:
        "Draft a new endpoint. Nothing reaches the spec, docs, SDKs or MCP until octri_publish_draft_endpoints.",
      inputSchema: schema(
        {
          method: { type: "string", description: "HTTP method, e.g. GET." },
          path: { type: "string", description: "OpenAPI path, e.g. /users/{id}." },
          summary: { type: "string" },
          description: { type: "string" },
        },
        ["method", "path", "summary"],
      ),
    },
    {
      name: "octri_mark_endpoint_deletion",
      description: "Mark an endpoint the spec has for removal on the next publish.",
      inputSchema: schema(
        { method: { type: "string" }, path: { type: "string" } },
        ["method", "path"],
      ),
    },
    {
      name: "octri_update_draft_endpoint",
      description: "Change a draft's summary or description. The method and path are fixed.",
      inputSchema: schema(
        {
          draft_id: { type: "string" },
          summary: { type: "string" },
          description: { type: "string" },
        },
        ["draft_id"],
      ),
    },
    {
      name: "octri_discard_draft_endpoint",
      description: "Drop a draft without publishing it.",
      inputSchema: schema({ draft_id: { type: "string" } }, ["draft_id"]),
    },
    {
      name: "octri_publish_draft_endpoints",
      description:
        "Write every draft into the spec as a new version, which then regenerates docs, SDKs and MCP. `commit_to_github` overrides the docs setting for this publish.",
      inputSchema: schema({ commit_to_github: { type: "boolean" } }),
    },

    // ── Webhooks ─────────────────────────────────────────────────────────────
    {
      name: "octri_list_webhooks",
      description:
        "Project webhooks with their events, state and a redacted URL. octri_list_webhook_events lists the events.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_webhook_events",
      description: "Every event a webhook can subscribe to.",
      inputSchema: schema({}),
    },
    {
      name: "octri_create_webhook",
      description:
        "Create a webhook. The URL must be HTTPS. The response carries the signing secret, which is never returned again: hand it to the person.",
      inputSchema: schema(
        {
          url: { type: "string" },
          events: { type: "array", items: { type: "string" } },
          type: { type: "string", enum: ["slack", "discord", "teams", "generic"] },
          label: { type: "string" },
        },
        ["url", "events", "label"],
      ),
    },
    {
      name: "octri_update_webhook",
      description: "Change a webhook's URL, events, label, or enable/disable it.",
      inputSchema: schema(
        {
          webhook_id: { type: "string" },
          url: { type: "string" },
          events: { type: "array", items: { type: "string" } },
          label: { type: "string" },
          enabled: { type: "boolean" },
        },
        ["webhook_id"],
      ),
    },
    {
      name: "octri_test_webhook",
      description: "Queue a test.ping delivery. Its result appears in octri_list_webhook_deliveries.",
      inputSchema: schema({ webhook_id: { type: "string" } }, ["webhook_id"]),
    },
    {
      name: "octri_list_webhook_deliveries",
      description: "A webhook's delivery history, newest first, with HTTP codes and errors.",
      inputSchema: schema(
        {
          webhook_id: { type: "string" },
          status: { type: "string", enum: ["success", "failure"] },
          limit: { type: "number" },
        },
        ["webhook_id"],
      ),
    },

    // ── Spec source, converter, quickstart ───────────────────────────────────
    {
      name: "octri_get_spec_source",
      description:
        "The current spec's raw text, as the auditor scores it, with the audit findings the project ignores.",
      inputSchema: schema({
        max_bytes: { type: "number", description: "Truncate the spec text. Defaults to 200000." },
      }),
    },
    {
      name: "octri_get_converter_status",
      description:
        "Whether the current spec came from the spec converter, the formats it imports, and the report size limit.",
      inputSchema: schema({}),
    },
    {
      name: "octri_import_conversion",
      description:
        "Import a conversion report exported from the spec converter. The API re-runs the conversion and ingests the result as the new current spec, only while `expected_spec_id` is still current (defaults to the spec current now).",
      inputSchema: schema(
        {
          report_json: { type: "string", description: "The report file's text." },
          expected_spec_id: { type: "string" },
        },
        ["report_json"],
      ),
    },
    {
      name: "octri_get_quickstart",
      description:
        "Endpoints marked as the README quickstart, the headline example in every SDK's README. None means the generator picks one.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_quickstart",
      description:
        "Mark or unmark an endpoint as the README quickstart. Takes a slug, operationId, or `METHOD /path`. Publishes the SDK settings at the next revision.",
      inputSchema: schema(
        {
          endpoint: { type: "string" },
          on: { type: "boolean", description: "false unmarks. Defaults to true." },
        },
        ["endpoint"],
      ),
    },

    // ── GitHub docs ──────────────────────────────────────────────────────────
    {
      name: "octri_list_github_docs_files",
      description:
        "The connected repo's .mdx and .md files, and the docs sync setting (which folder, whether pushes rewrite page drafts).",
      inputSchema: schema({}),
    },
    {
      name: "octri_read_github_docs_files",
      description: "Read up to 50 docs files from the connected repo by path.",
      inputSchema: schema(
        { paths: { type: "array", items: { type: "string" } } },
        ["paths"],
      ),
    },
    {
      name: "octri_set_github_docs_sync",
      description:
        "Turn docs sync on push on or off. On, every push touching an .mdx/.md file under `folder` rewrites that page's draft; readers still see it only after Publish.",
      inputSchema: schema(
        {
          enabled: { type: "boolean" },
          folder: { type: "string", description: "e.g. docs/. Empty is the whole repo." },
        },
        ["enabled"],
      ),
    },

    // ── The hosted MCP server as it runs ─────────────────────────────────────
    // Creating an installation, replacing its credential, rotating its token or
    // widening who may use it are left to the CLI and the dashboard: each would
    // pass a secret through the agent, or let text the agent read open access.
    {
      name: "octri_get_mcp_domain",
      description:
        "The hosted MCP server's custom domain: hostname, DNS status, certificate, the CNAME and TXT records still to add, and the address agents connect to once it serves.",
      inputSchema: schema({}),
    },
    {
      name: "octri_verify_mcp_domain",
      description: "Check the custom domain's DNS records now. Changes nothing else.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_mcp_installations",
      description:
        "Installations of the hosted MCP server: named connections with a stored credential (shown only as a hint), who may use each, and its limits (read-only, dry run, denied tools).",
      inputSchema: schema({}),
    },
    {
      name: "octri_restrict_mcp_installation",
      description:
        "Tighten one installation's limits: make it read-only, put it in dry run, or deny more tools. Never loosens anything; applies at once.",
      inputSchema: schema(
        {
          installation_id: { type: "string" },
          read_only: { type: "boolean", description: "true makes it read-only." },
          dry_run: { type: "boolean", description: "true returns requests unsent." },
          deny_tools: { type: "array", items: { type: "string" }, description: "Tool names added to the denied list." },
        },
        ["installation_id"],
      ),
    },
    {
      name: "octri_list_mcp_connections",
      description:
        "People signed in to the hosted server through Octri sign-in. With `installation_id`, those signed in through that installation; with `mine: true`, the caller's own.",
      inputSchema: schema({ installation_id: { type: "string" }, mine: { type: "boolean" } }),
    },
    {
      name: "octri_list_mcp_audit",
      description:
        "The audit log of writes agents attempted through the hosted server, newest first, arguments already redacted. Pass `next_cursor` back as `cursor` for the next page.",
      inputSchema: schema({
        tool: { type: "string" },
        outcome: { type: "string", enum: [...api.MCP_AUDIT_OUTCOMES] },
        source: { type: "string", enum: [...api.MCP_AUDIT_SOURCES] },
        who: { type: "string", description: "A session or identity, matched exactly." },
        from: { type: "string", description: "ISO datetime." },
        to: { type: "string", description: "ISO datetime." },
        cursor: { type: "string" },
        limit: { type: "number", description: "1 to 200. Defaults to 50." },
      }),
    },
    {
      name: "octri_get_mcp_changes",
      description:
        "Recent releases of the tools agents are served, newest first, each with what it added, removed, renamed or broke, and whether agents are told.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_mcp_history",
      description:
        "The MCP's publish history, newest first: each MCP Publish or rollback, who did it, and what it changed from the one before (tools added, removed or changed; settings). With `seq`: that publish, its package targets rebuilt from it (npm, PyPI, Docker, Worker, Claude Code plugin; file, size, sha256), and what rolling back to it would change, including what the docs changed since (a rollback never touches the docs).",
      inputSchema: schema({
        seq: { type: "number", description: "One publish's number." },
        limit: { type: "number", description: "1 to 200. Defaults to 20." },
        before: { type: "number", description: "Only publishes numbered below this." },
      }),
    },
    {
      name: "octri_get_mcp_outages",
      description:
        "Which MCP tools have an uptime check behind them, and which are down or degraded now.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_mcp_quality",
      description:
        "The tool quality score of what agents are served, out of 10: per-tool grades, findings with their `key` and suggested rewrites, server findings, and the trend across publishes.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_mcp_finding_ignored",
      description:
        "Dismiss a tool quality finding, or bring it back, by the `key` octri_get_mcp_quality reports. Only the score changes; agents see nothing new.",
      inputSchema: schema({ key: { type: "string" }, ignored: { type: "boolean" } }, ["key", "ignored"]),
    },

    // ── Status page, SLOs, docs releases ─────────────────────────────────────
    {
      name: "octri_list_incidents",
      description: "The public status page's incidents, newest first, each with its timeline of updates.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_announcements",
      description: "The public status page's banners, with the window each shows in.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_slos",
      description:
        "Transactions with an SLO target, judged on the window: p95 and error rate against target, breaches, and budget burn (past 1 is spent).",
      inputSchema: schema({ range: { type: "string", description: "e.g. 1h, 24h, 7d. Defaults to 24h." } }),
    },
    {
      name: "octri_set_slo",
      description: "Add or replace a transaction's SLO. Give `max_p95_ms`, `max_error_rate` (a fraction, 0.01 is 1%), or both.",
      inputSchema: schema(
        {
          transaction: { type: "string", description: "As monitoring names it, e.g. GET /users/:id." },
          max_p95_ms: { type: "number" },
          max_error_rate: { type: "number" },
        },
        ["transaction"],
      ),
    },
    {
      name: "octri_list_docs_releases",
      description: "The API Studio's docs release history, newest first, and the live release.",
      inputSchema: schema({ page: { type: "number" }, limit: { type: "number" } }),
    },

    // ── Projects, specs and builds ───────────────────────────────────────────
    {
      name: "octri_get_project",
      description: "One project's stored settings.",
      inputSchema: schema({}),
    },
    {
      name: "octri_create_project",
      description: "Create a project in the organisation. Returns its id; this does not change the CLI's selected project.",
      inputSchema: schema({ name: { type: "string" }, description: { type: "string" } }, ["name"]),
    },
    {
      name: "octri_get_spec_status",
      description: "One spec's processing state: parsing, docs generation and any failure.",
      inputSchema: schema({ spec_id: { type: "string" } }, ["spec_id"]),
    },
    {
      name: "octri_download_conversion_report",
      description: "Save the current spec's conversion report to the local cache and return its path. Only for a spec imported from the converter.",
      inputSchema: schema({}),
    },
    {
      name: "octri_audit_sdk",
      description: "Score the current spec for SDK generation: the score, each finding, and whether it can be applied automatically.",
      inputSchema: schema({}),
    },
    {
      name: "octri_apply_audit_finding",
      description: "Apply one audit finding's fix to the spec. Returns the new score.",
      inputSchema: schema(
        {
          key: { type: "string", description: "The finding's key, from octri_audit_sdk." },
          input: { type: "string", description: "The value the fix needs, for findings that ask for one." },
        },
        ["key"],
      ),
    },
    {
      name: "octri_ignore_audit_finding",
      description: "Ignore one audit finding, or restore it with `ignored: false`. Returns the new score.",
      inputSchema: schema({ key: { type: "string" }, ignored: { type: "boolean", description: "Defaults to true." } }, ["key"]),
    },
    {
      name: "octri_list_build_artifacts",
      description: "One build's artifacts: language, version, size, publish state, package name and any share link.",
      inputSchema: schema({ build_id: { type: "string" } }, ["build_id"]),
    },
    {
      name: "octri_get_build_stats",
      description: "Build health from the latest page of builds: the count by status and failures by language.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_job_summary",
      description: "Docs generation jobs for the project: queued, processing, complete and failed counts.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_job",
      description: "One generation job with its progress.",
      inputSchema: schema({ job_id: { type: "string" } }, ["job_id"]),
    },

    // ── Organisation ─────────────────────────────────────────────────────────
    {
      name: "octri_list_orgs",
      description: "Every organisation the signed-in user belongs to.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_org",
      description: "One organisation. Omit `org_id` for the active one.",
      inputSchema: schema({ org_id: { type: "string" } }),
    },
    {
      name: "octri_get_org_usage",
      description: "Usage and credits this period. Omit `org_id` for the active organisation.",
      inputSchema: schema({ org_id: { type: "string" } }),
    },
    {
      name: "octri_get_billing",
      description: "Plan and billing status. Omit `org_id` for the active organisation.",
      inputSchema: schema({ org_id: { type: "string" } }),
    },
    {
      name: "octri_list_invoices",
      description: "Past invoices. Omit `org_id` for the active organisation.",
      inputSchema: schema({ org_id: { type: "string" } }),
    },
    {
      name: "octri_list_members",
      description: "Organisation members and their roles. Omit `org_id` for the active organisation.",
      inputSchema: schema({ org_id: { type: "string" } }),
    },
    {
      name: "octri_list_invites",
      description: "Pending invitations. Omit `org_id` for the active organisation.",
      inputSchema: schema({ org_id: { type: "string" } }),
    },
    {
      name: "octri_list_api_keys",
      description: "API keys by name and prefix, with when each was last used. Never the key itself.",
      inputSchema: schema({}),
    },

    // ── GitHub ───────────────────────────────────────────────────────────────
    {
      name: "octri_get_github_status",
      description: "The project's linked repository, branch, spec path, auto-sync and docs sync state.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_github_app_status",
      description: "Whether the Octri GitHub App is installed for this project.",
      inputSchema: schema({}),
    },
    {
      name: "octri_sync_github_spec",
      description: "Pull the spec from the linked repository now.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_github_auto_sync",
      description: "Turn pulling the spec on every push on or off.",
      inputSchema: schema({ enabled: { type: "boolean" } }, ["enabled"]),
    },

    // ── Monitoring ───────────────────────────────────────────────────────────
    {
      name: "octri_get_monitoring_status",
      description: "Whether monitoring is on for the project, with its environment, ingest URL, status page and docs banner state.",
      inputSchema: schema({}),
    },
    {
      name: "octri_set_monitoring_enabled",
      description: "Turn monitoring on or off for the project. SDKs must be rebuilt to carry a new ingest config.",
      inputSchema: schema({ enabled: { type: "boolean" } }, ["enabled"]),
    },
    {
      name: "octri_get_monitoring_config",
      description: "The ingest URL and environment. The ingest token is left out.",
      inputSchema: schema({}),
    },
    {
      name: "octri_send_monitoring_test_event",
      description: "Send a test event through monitoring. It appears as an issue within a few seconds.",
      inputSchema: schema({}),
    },
    {
      name: "octri_comment_on_issue",
      description: "Add a comment to a monitoring issue.",
      inputSchema: schema({ issue_id: { type: "string" }, body: { type: "string" } }, ["issue_id", "body"]),
    },
    {
      name: "octri_list_traces",
      description: "Recent request traces, newest first.",
      inputSchema: schema({ range: { type: "string", description: "Defaults to 24h." }, limit: { type: "number", description: "Defaults to 25." } }),
    },
    {
      name: "octri_get_trace",
      description: "One trace with its spans.",
      inputSchema: schema({ trace_id: { type: "string" } }, ["trace_id"]),
    },
    {
      name: "octri_list_monitoring_artifacts",
      description: "Uploaded source maps (`kind: \"sourcemaps\"`) or source files (`kind: \"source-files\"`), optionally for one release.",
      inputSchema: schema({ kind: { type: "string", enum: ["sourcemaps", "source-files"] }, release: { type: "string" } }, ["kind"]),
    },
    {
      name: "octri_list_alerts",
      description: "Monitoring alert rules.",
      inputSchema: schema({}),
    },
    {
      name: "octri_create_alert",
      description: "Create an alert rule that posts to a webhook, Slack, Discord or Teams URL, or opens a PagerDuty incident or Opsgenie alert. `threshold` defaults to 10 and `window_minutes` to 15.",
      inputSchema: schema(
        {
          name: { type: "string" },
          url: { type: "string", description: "Where the alert is sent. Required for every channel except pagerduty and opsgenie." },
          routing_key: { type: "string", description: "The PagerDuty Events API v2 integration key. Required for pagerduty." },
          api_key: { type: "string", description: "The Opsgenie API integration key. Required for opsgenie." },
          region: { type: "string", enum: ["us", "eu"], description: "The Opsgenie region. Defaults to us." },
          channel: { type: "string", enum: ["webhook", "slack", "discord", "teams", "pagerduty", "opsgenie"], description: "Defaults to webhook." },
          kind: { type: "string", enum: ["threshold", "new_issue", "regression"], description: "Defaults to threshold." },
          threshold: { type: "number" },
          window_minutes: { type: "number" },
          query: { type: "string" },
        },
        ["name"],
      ),
    },
    {
      name: "octri_evaluate_alerts",
      description: "Evaluate every alert rule now and return which would fire.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_checks",
      description: "Uptime checks and their latest results.",
      inputSchema: schema({}),
    },
    {
      name: "octri_run_check",
      description: "Run one uptime check now.",
      inputSchema: schema({ check_id: { type: "string" } }, ["check_id"]),
    },
    {
      name: "octri_generate_checks",
      description: "Create or update uptime checks from the spec's GET and HEAD operations.",
      inputSchema: schema({ base_url: { type: "string" }, interval_minutes: { type: "number" } }),
    },
    {
      name: "octri_get_incident",
      description: "One status page incident with its full timeline.",
      inputSchema: schema({ incident_id: { type: "string" } }, ["incident_id"]),
    },

    // ── Docs ─────────────────────────────────────────────────────────────────
    {
      name: "octri_translations_status",
      description: "How far each docs language has got: translated, stale, reviewed, unpublished and not started, per language. With `locale`, also the pages and items not done in it.",
      inputSchema: schema({ locale: { type: "string", description: "A language code, e.g. fr or pt-BR." } }),
    },
    {
      name: "octri_translate_docs",
      description:
        "AI translation of the docs into one language, on the org's credits. Without `confirm: true` it only returns the credit estimate and spends nothing: show it to the person and call again with `confirm: true` once they agree. `scope` is missing (default), stale or all. `publish: true` publishes as it goes and needs --allow-publish.",
      inputSchema: schema(
        {
          locale: { type: "string", description: "A language code the site has, e.g. fr." },
          scope: { type: "string", enum: ["missing", "stale", "all"] },
          publish: { type: "boolean" },
          confirm: { type: "boolean", description: "true starts the run after the person agreed to the estimate." },
        },
        ["locale"],
      ),
    },
    {
      name: "octri_generate_doc_pages",
      description: "Queue docs generation for missing and stale pages, or every page with `all: true`. `clear_overrides` discards manual edits and needs --allow-delete.",
      inputSchema: schema({ all: { type: "boolean" }, clear_overrides: { type: "boolean" } }),
    },
    {
      name: "octri_regenerate_doc_page",
      description: "Queue one page for regeneration.",
      inputSchema: schema({ page_id: { type: "string", description: "The page's id, from octri_list_doc_pages." } }, ["page_id"]),
    },
    {
      name: "octri_set_doc_page_title",
      description: "Rename one docs page.",
      inputSchema: schema({ page_id: { type: "string" }, title: { type: "string" } }, ["page_id", "title"]),
    },
    {
      name: "octri_list_docs_changelog",
      description: "The project's changelog entries, newest first.",
      inputSchema: schema({ limit: { type: "number", description: "Defaults to 20." } }),
    },
    {
      name: "octri_list_guides",
      description: "The project's guides, drafted and published.",
      inputSchema: schema({}),
    },
    {
      name: "octri_get_guide",
      description: "One guide with its content.",
      inputSchema: schema({ guide_id: { type: "string" } }, ["guide_id"]),
    },
    {
      name: "octri_create_guide",
      description:
        "Create a guide from scratch as an unpublished draft. `body_mdx` is the page in MDX; `slug` is its URL segment (lowercase letters, digits, hyphens). Readers see nothing until octri_publish_guide.",
      inputSchema: schema(
        {
          title: { type: "string" },
          slug: { type: "string" },
          body_mdx: { type: "string" },
          group_id: { type: "string", description: "The guide group it sits in, from octri_list_guides. Omit for none." },
        },
        ["title", "slug", "body_mdx"],
      ),
    },
    {
      name: "octri_update_guide",
      description: "Save changes to a guide's draft: its title, slug or MDX body. Readers see them once the guide is published.",
      inputSchema: schema(
        { guide_id: { type: "string" }, title: { type: "string" }, slug: { type: "string" }, body_mdx: { type: "string" } },
        ["guide_id"],
      ),
    },
    {
      name: "octri_get_docs_domain",
      description: "The docs site's custom domain, its DNS records and verification state.",
      inputSchema: schema({}),
    },
    {
      name: "octri_verify_docs_domain",
      description: "Check the docs custom domain's DNS records now.",
      inputSchema: schema({}),
    },
    {
      name: "octri_list_docs_versions",
      description: "The docs site's API versions, which are published, and the default.",
      inputSchema: schema({}),
    },
    {
      name: "octri_label_docs_version",
      description: "Set the label readers see for a docs version.",
      inputSchema: schema({ spec_id: { type: "string" }, label: { type: "string" } }, ["spec_id", "label"]),
    },
    {
      name: "octri_list_builtin_components",
      description: "The docs components every project has without defining them.",
      inputSchema: schema({}),
    },

    // ── MCP Studio ───────────────────────────────────────────────────────────
    {
      name: "octri_list_guide_workflows",
      description: "Which guides have a workflow tool, and whether each is current. Pass `guide` (a slug or id) for one guide.",
      inputSchema: schema({ guide: { type: "string" } }),
    },
    {
      name: "octri_get_claude_plugin",
      description: "The project's Claude Code plugin: its marketplace address, slash commands and included guides.",
      inputSchema: schema({}),
    },
    {
      name: "octri_download_claude_plugin",
      description: "Save the Claude Code plugin as a zip in the local cache and return its path. `practice: true` takes the practice-mode variant.",
      inputSchema: schema({ practice: { type: "boolean" } }),
    },
    {
      name: "octri_download_mcp_package",
      description: "Save the project's MCP server to the local cache and return its path: the npm or PyPI package by default, or with `target`, an MCP Bundle, Docker build context or Cloudflare Worker project. `group` narrows a bundle to one tool group.",
      inputSchema: schema({
        registry: { type: "string", enum: ["npm", "pypi"] },
        target: { type: "string", enum: ["bundle", "docker", "worker"] },
        group: { type: "string" },
      }),
    },
    {
      name: "octri_export_mcp_audit",
      description: "Save the attempted-writes log to the local cache as CSV or JSON and return its path. Filters match octri_list_mcp_audit; `from` and `to` are ISO datetimes.",
      inputSchema: schema({
        format: { type: "string", enum: ["csv", "json"], description: "Defaults to csv." },
        tool: { type: "string" },
        outcome: { type: "string", enum: [...api.MCP_AUDIT_OUTCOMES] },
        source: { type: "string", enum: [...api.MCP_AUDIT_SOURCES] },
        who: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
      }),
    },
    {
      name: "octri_run_mcp_test",
      description: "Queue an agent test of the MCP server, which spends credits. Tests the published tools unless `draft` is given. `tasks` replaces the saved sample tasks first. Returns the run; poll octri_get_mcp_test_run until its state is no longer queued or running.",
      inputSchema: schema({
        models: { type: "array", items: { type: "string" } },
        repeat: { type: "number", description: "Attempts per task, from 1 to 5." },
        task_ids: { type: "array", items: { type: "string" } },
        tasks: { type: "array", items: { type: "object" } },
        draft: { type: "object" },
      }),
    },
    {
      name: "octri_get_mcp_test_run",
      description: "One agent test run: its state, verdicts by model and task, and any error.",
      inputSchema: schema({ run_id: { type: "string" } }, ["run_id"]),
    },
  ];

  if (options.allowPublish) {
    list.push({
      name: "octri_rollback_mcp",
      description:
        "Publish an earlier MCP publish again (octri_get_mcp_history), as a new publish: every agent is served it at once. Rolls back the MCP only, never the docs or the SDK release. `republish` also publishes the package again, as a new version, to registries that had a release.",
      inputSchema: schema(
        {
          seq: { type: "number" },
          republish: { type: "array", items: { type: "string", enum: ["npm", "pypi"] } },
        },
        ["seq"],
      ),
    });
    list.push({
      name: "octri_publish_doc_page",
      description: "Publish one page's draft. Readers see it at once.",
      inputSchema: schema({ page_id: { type: "string" } }, ["page_id"]),
    });
    list.push({
      name: "octri_publish_guide",
      description: "Publish one guide's draft. Readers see it at once.",
      inputSchema: schema({ guide_id: { type: "string" } }, ["guide_id"]),
    });
    list.push({
      name: "octri_publish_docs_version",
      description: "Publish a spec as a version of the docs site.",
      inputSchema: schema({ spec_id: { type: "string" } }, ["spec_id"]),
    });
    list.push({
      name: "octri_unpublish_docs_version",
      description: "Take a version off the docs site. Readers lose it at once.",
      inputSchema: schema({ spec_id: { type: "string" } }, ["spec_id"]),
    });
    list.push({
      name: "octri_set_default_docs_version",
      description: "Make a published version the one readers get by default.",
      inputSchema: schema({ spec_id: { type: "string" } }, ["spec_id"]),
    });
    list.push({
      name: "octri_set_docs_domain",
      description: "Put the docs site on a custom hostname. Returns the DNS records to add.",
      inputSchema: schema({ hostname: { type: "string" } }, ["hostname"]),
    });
    list.push({
      name: "octri_init_sdk_repo",
      description: "Connect one language to its staging and production GitHub repositories and push the first commit.",
      inputSchema: schema(
        {
          language: { type: "string" },
          staging_owner: { type: "string" },
          staging_repo: { type: "string" },
          staging_branch: { type: "string" },
          production_owner: { type: "string" },
          production_repo: { type: "string" },
          production_branch: { type: "string" },
        },
        ["language", "staging_owner", "staging_repo", "staging_branch", "production_owner", "production_repo", "production_branch"],
      ),
    });
    list.push({
      name: "octri_upload_monitoring_files",
      description: "Upload source maps or source files from local paths for one release. Use `dry_run: true` to see what would be sent.",
      inputSchema: schema(
        {
          kind: { type: "string", enum: ["sourcemaps", "sources"] },
          paths: { type: "array", items: { type: "string" } },
          release: { type: "string" },
          dry_run: { type: "boolean" },
        },
        ["kind", "paths", "release"],
      ),
    });
    list.push({
      name: "octri_publish_build",
      description:
        "Publish a ready build's artifacts to package registries. Irreversible for public registries. Prefer mode `pack` unless a release was explicitly requested.",
      inputSchema: schema(
        {
          build_id: { type: "string" },
          languages: { type: "array", items: { type: "string" } },
          mode: { type: "string", enum: ["pack", "release"] },
        },
        ["build_id"],
      ),
    });
    list.push({
      name: "octri_publish_mcp_package",
      description:
        "Publish the project's MCP server under the customer's package name, to npm or, with `registry: \"pypi\"`, to PyPI, using the linked account. Irreversible. Omit `version` for the next patch.",
      inputSchema: schema({ version: { type: "string" }, registry: { type: "string", enum: ["npm", "pypi"] } }),
    });
    list.push({
      name: "octri_publish_docs_nav",
      description:
        "Publish the drafted docs IA: the sidebar, home page and redirects go live for readers together.",
      inputSchema: schema({}),
    });
    // Public the moment they are written: the status page has no draft.
    list.push({
      name: "octri_create_incident",
      description: "Open an incident on the public status page, with its first update. Readers see it at once.",
      inputSchema: schema(
        {
          title: { type: "string" },
          body: { type: "string", description: "The first update readers see." },
          status: { type: "string", enum: [...api.INCIDENT_STATUSES] },
          impact: { type: "string", enum: [...api.INCIDENT_IMPACTS] },
          affected_check_ids: { type: "array", items: { type: "string" } },
        },
        ["title", "body"],
      ),
    });
    list.push({
      name: "octri_post_incident_update",
      description: "Add an update to an incident's public timeline. Its status becomes the incident's; `resolved` closes it.",
      inputSchema: schema(
        {
          incident_id: { type: "string" },
          body: { type: "string" },
          status: { type: "string", enum: [...api.INCIDENT_STATUSES] },
        },
        ["incident_id", "body"],
      ),
    });
    list.push({
      name: "octri_update_incident",
      description: "Change an incident's title, impact or affected checks. The timeline is unchanged.",
      inputSchema: schema(
        {
          incident_id: { type: "string" },
          title: { type: "string" },
          impact: { type: "string", enum: [...api.INCIDENT_IMPACTS] },
          affected_check_ids: { type: "array", items: { type: "string" } },
        },
        ["incident_id"],
      ),
    });
    list.push({
      name: "octri_save_announcement",
      description:
        "Post a status page banner, or change one with `announcement_id`. `starts_at` / `ends_at` are ISO datetimes; null clears one.",
      inputSchema: schema(
        {
          announcement_id: { type: "string" },
          title: { type: "string", description: "Required for a new banner." },
          body: { type: "string" },
          level: { type: "string", enum: [...api.ANNOUNCEMENT_LEVELS] },
          starts_at: { type: ["string", "null"] },
          ends_at: { type: ["string", "null"] },
        },
      ),
    });
    list.push({
      name: "octri_set_mcp_domain",
      description:
        "Put the hosted MCP server on a custom hostname, replacing any there. Agents on the old host lose it. Returns the DNS records to add.",
      inputSchema: schema({ hostname: { type: "string" } }, ["hostname"]),
    });
  }

  if (options.allowDelete) {
    list.push({
      name: "octri_delete_spec",
      description: "Permanently delete a spec from a project.",
      inputSchema: schema({ spec_id: { type: "string" } }, ["spec_id"]),
    });
    list.push({
      name: "octri_delete_component",
      description:
        "Permanently delete a custom docs component. Pages that use it stop rendering it.",
      inputSchema: schema({ component: { type: "string", description: "Name or id." } }, ["component"]),
    });
    list.push({
      name: "octri_delete_webhook",
      description: "Permanently delete a webhook and its delivery history.",
      inputSchema: schema({ webhook_id: { type: "string" } }, ["webhook_id"]),
    });
    list.push({
      name: "octri_remove_mcp_domain",
      description: "Remove the hosted MCP server's custom domain. Agents connected through it lose it at once.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_revoke_mcp_installation",
      description: "Revoke an installation: deletes its stored credential and cuts off every agent using it.",
      inputSchema: schema({ installation_id: { type: "string" } }, ["installation_id"]),
    });
    list.push({
      name: "octri_revoke_mcp_connection",
      description:
        "Sign someone out of the hosted server by connection id; with `installation_id`, out of that installation. `all: true` signs everyone out of Octri sign-in.",
      inputSchema: schema({
        grant_id: { type: "string" },
        installation_id: { type: "string" },
        all: { type: "boolean" },
      }),
    });
    list.push({
      name: "octri_delete_incident",
      description: "Delete an incident and its history from the status page. Resolving it keeps the record.",
      inputSchema: schema({ incident_id: { type: "string" } }, ["incident_id"]),
    });
    list.push({
      name: "octri_delete_announcement",
      description: "Take a status page banner down.",
      inputSchema: schema({ announcement_id: { type: "string" } }, ["announcement_id"]),
    });
    list.push({
      name: "octri_delete_slo",
      description: "Remove a transaction's SLO target.",
      inputSchema: schema({ transaction: { type: "string" } }, ["transaction"]),
    });
    list.push({
      name: "octri_remove_docs_domain",
      description: "Remove the docs site's custom domain. Readers on it lose the site at once.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_delete_alert",
      description: "Delete a monitoring alert rule.",
      inputSchema: schema({ alert_id: { type: "string" } }, ["alert_id"]),
    });
    list.push({
      name: "octri_remove_member",
      description: "Remove someone from the organisation, ending their access. Omit `org_id` for the active organisation.",
      inputSchema: schema({ user_id: { type: "string" }, org_id: { type: "string" } }, ["user_id"]),
    });
    list.push({
      name: "octri_revoke_invite",
      description: "Withdraw a pending invitation. Omit `org_id` for the active organisation.",
      inputSchema: schema({ invite_id: { type: "string" }, org_id: { type: "string" } }, ["invite_id"]),
    });
    list.push({
      name: "octri_revoke_api_key",
      description: "Revoke an API key. Anything using it stops working at once.",
      inputSchema: schema({ key_id: { type: "string" } }, ["key_id"]),
    });
    list.push({
      name: "octri_disconnect_github",
      description: "Unlink the project's GitHub repository.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_forget_mcp_connection",
      description: "End one of your own hosted MCP connections.",
      inputSchema: schema({ grant_id: { type: "string" } }, ["grant_id"]),
    });
  }

  if (options.allowCredentials === true) {
    const secretEnv = { type: "string", description: "Name of the environment variable holding the secret, in this server's environment. Not the secret itself." };
    const installationAccess = { type: "array", items: { type: "string", enum: ["token", "team", "link"] } };
    const credentialFields = {
      scheme: { type: "string", enum: ["apiKey", "bearer", "basic"] },
      secret_env: secretEnv,
      username: { type: "string", description: "Required for `basic`." },
      header: { type: "string", description: "Header name for `apiKey`." },
    };
    list.push({
      name: "octri_auth_login",
      description: "Sign this CLI profile in. The password is read from `password_env`; `code` answers a two-factor challenge.",
      inputSchema: schema({ email: { type: "string" }, password_env: secretEnv, code: { type: "string" } }, ["email", "password_env"]),
    });
    list.push({
      name: "octri_auth_logout",
      description: "Sign this CLI profile out, here and on the server. Later tool calls fail until it signs in again.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_auth_token",
      description: "Return the profile's bearer token. The token reaches this conversation.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_auth_profiles",
      description: "The CLI profiles on this machine and which one is current.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_get_config",
      description: "The current CLI profile with stored secrets masked, and the config file's path.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_set_config",
      description: "Set `apiUrl`, `defaultProject`, `defaultLanguages` (comma-separated) or `apiKey` on the current CLI profile. Later tool calls use it.",
      inputSchema: schema({ key: { type: "string" }, value: { type: "string" } }, ["key", "value"]),
    });
    list.push({
      name: "octri_use_profile",
      description: "Make a CLI profile current, creating it if needed. Later tool calls use it, unless the server was started with --profile.",
      inputSchema: schema({ profile: { type: "string" }, api_url: { type: "string" } }, ["profile"]),
    });
    list.push({
      name: "octri_select_project",
      description: "Make a project the CLI's selected project, on this machine.",
      inputSchema: schema({ project_id: { type: "string" } }, ["project_id"]),
    });
    list.push({
      name: "octri_switch_org",
      description: "Act as another organisation. Clears the selected project, which belonged to the old one.",
      inputSchema: schema({ org_id: { type: "string" } }, ["org_id"]),
    });
    list.push({
      name: "octri_create_api_key",
      description:
        "Create an API key. The key reaches this conversation, and this is the only time it is shown. `expires` is a date or ISO datetime. `project_only` makes it work for this project only, with your own permissions there.",
      inputSchema: schema({ name: { type: "string" }, expires: { type: "string" }, project_only: { type: "boolean" } }, ["name"]),
    });
    list.push({
      name: "octri_connect_github",
      description: "Link a GitHub repository as the project's spec source. `branch` defaults to main and `path` to openapi.yaml.",
      inputSchema: schema({ owner: { type: "string" }, repo: { type: "string" }, branch: { type: "string" }, path: { type: "string" } }, ["owner", "repo"]),
    });
    list.push({
      name: "octri_reveal_monitoring_token",
      description: "The ingest URL and environment with the ingest token. The token reaches this conversation.",
      inputSchema: schema({}),
    });
    list.push({
      name: "octri_set_member_role",
      description: "Change a member's role. Omit `org_id` for the active organisation.",
      inputSchema: schema({ user_id: { type: "string" }, role: { type: "string", enum: ["admin", "member", "viewer"] }, org_id: { type: "string" } }, ["user_id", "role"]),
    });
    list.push({
      name: "octri_create_invite",
      description: "Invite someone to the organisation by email. `role` defaults to member. Omit `org_id` for the active organisation.",
      inputSchema: schema({ email: { type: "string" }, role: { type: "string", enum: ["admin", "member", "viewer"] }, org_id: { type: "string" } }, ["email"]),
    });
    list.push({
      name: "octri_resend_invite",
      description: "Send a pending invitation again. Omit `org_id` for the active organisation.",
      inputSchema: schema({ invite_id: { type: "string" }, org_id: { type: "string" } }, ["invite_id"]),
    });
    list.push({
      name: "octri_create_mcp_installation",
      description: "Create a hosted MCP installation that stores a credential. Any token it issues, and the address of a link-access installation, reach this conversation. `access` defaults to token only.",
      inputSchema: schema(
        {
          name: { type: "string" },
          ...credentialFields,
          access: installationAccess,
          read_only: { type: "boolean" },
          dry_run: { type: "boolean" },
          deny_tools: { type: "array", items: { type: "string" } },
        },
        ["name", "scheme", "secret_env"],
      ),
    });
    list.push({
      name: "octri_update_mcp_installation",
      description: "Change an installation's name, access or limits, including opening it wider. Fields left out keep their value. A token issued by turning token access on reaches this conversation.",
      inputSchema: schema(
        {
          installation_id: { type: "string" },
          name: { type: "string" },
          access: installationAccess,
          read_only: { type: "boolean" },
          dry_run: { type: "boolean" },
          deny_tools: { type: "array", items: { type: "string" } },
        },
        ["installation_id"],
      ),
    });
    list.push({
      name: "octri_replace_mcp_installation_credential",
      description: "Replace the credential an installation stores.",
      inputSchema: schema({ installation_id: { type: "string" }, ...credentialFields }, ["installation_id", "scheme", "secret_env"]),
    });
    list.push({
      name: "octri_rotate_mcp_installation_token",
      description: "Issue an installation a new token; the old one stops working. The new token reaches this conversation.",
      inputSchema: schema({ installation_id: { type: "string" } }, ["installation_id"]),
    });
  }

  return list;
}

// ─── Dispatch ─────────────────────────────────────────────────────────────────

type Args = Record<string, unknown>;

function projectOf(ctx: ToolContext, args: Args): string {
  const explicit = args.project_id;
  // Interpolated into every request path: `P/nav/publish#` would turn any
  // ungated POST into the gated one. Checked again here beside `assertSafeIds`
  // so no caller of this helper can skip it.
  return ctx.client.requireProject(
    typeof explicit === "string" ? pathSegment(explicit, SAFE_ID, "project_id") : undefined,
  );
}

/**
 * An installation as an agent may see it. With link access the address alone
 * lets anyone call the API with the stored credential, so it is a secret like
 * a token: withheld, as an agent could pass it on (a webhook URL is enough).
 */
export function installationForAgent(installation: api.McpInstallation): api.McpInstallation | (Omit<api.McpInstallation, "url"> & { url: null; urlWithheld: string }) {
  // Shown only when link access is known to be off: an unreadable answer withholds it.
  if ((installation.access as api.McpInstallationAccess | undefined)?.link === false) return installation;
  return {
    ...installation,
    url: null,
    urlWithheld: "Anyone with this installation's link can use it, so the link is not shown here. It is in MCP Studio and in `octri mcp installations`.",
  };
}

/**
 * Refuses any `*_id` argument that is not a plain id, before a tool runs.
 *
 * Ids from an agent reach request paths, and an agent can be steered by text it
 * read. An id carrying `/`, `?`, `#` or `..` re-targets the request: an
 * ungated tool could then reach a route an operator flag guards, such as token
 * rotation, whose answer goes back to the agent. Every id the API issues
 * (ObjectIds, UUIDs, `inst_…`) fits SAFE_ID.
 */
export function assertSafeIds(args: Args): void {
  for (const [key, value] of Object.entries(args)) {
    if ((key === "id" || key.endsWith("_id")) && typeof value === "string" && value !== "") {
      pathSegment(value, SAFE_ID, key);
    }
  }
}

function stringArg(args: Args, key: string, fallback?: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "") {
    if (fallback !== undefined) return fallback;
    throw new Error(`\`${key}\` is required.`);
  }
  return value;
}

function numberArg(args: Args, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Copies an optional string argument through only when the agent supplied one. */
function optionalString(args: Args, key: string): Record<string, string> {
  const value = args[key];
  return typeof value === "string" && value !== "" ? { [key]: value } : {};
}

function stringList(args: Args, key: string): string[] {
  const value = args[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** Copies an optional boolean argument through only when the agent supplied one. */
function optionalBoolean(args: Args, key: string): Record<string, boolean> {
  const value = args[key];
  return typeof value === "boolean" ? { [key]: value } : {};
}

/** An optional argument that must be one of `allowed`; undefined when the agent left it out. */
function enumArg<T extends string>(args: Args, key: string, allowed: readonly T[]): T | undefined {
  const value = args[key];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`\`${key}\` must be one of ${allowed.join(", ")}.`);
  }
  return value as T;
}

/** An optional object argument, passed through for the API to validate. */
function objectArg(args: Args, key: string): Args | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`\`${key}\` must be an object.`);
  }
  return value as Args;
}

/** An array of objects; anything else in it is dropped. The API validates the fields. */
function objectList(args: Args, key: string): Args[] {
  const value = args[key];
  if (!Array.isArray(value)) throw new Error(`\`${key}\` must be an array.`);
  return value.filter(
    (item): item is Args => typeof item === "object" && item !== null && !Array.isArray(item),
  );
}

function requirePublish(ctx: ToolContext): void {
  if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
}

function requireDelete(ctx: ToolContext): void {
  if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
}

function requireCredentials(ctx: ToolContext): void {
  if (ctx.options.allowCredentials !== true) throw new Error("Credential tools are disabled. Restart with --allow-credentials.");
}

/** The named org, or the one the session is acting as. */
async function orgOf(ctx: ToolContext, args: Args): Promise<string> {
  return typeof args.org_id === "string" && args.org_id !== "" ? args.org_id : (await api.me(ctx.client)).org.id;
}

/** Reads a secret from the variable an argument names, so the value never enters the conversation. */
function secretFromEnv(args: Args, key: string): string {
  const name = stringArg(args, key);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`\`${key}\` takes a variable's name, e.g. API_TOKEN.`);
  const secret = process.env[name] ?? "";
  if (secret === "") throw new Error(`$${name} is empty or not set in this server's environment.`);
  return secret;
}

function credentialOf(args: Args): api.McpInstallationCredential {
  const scheme = enumArg(args, "scheme", ["apiKey", "bearer", "basic"] as const);
  if (scheme === undefined) throw new Error("`scheme` is required.");
  if (scheme === "basic") return { kind: "basic", username: stringArg(args, "username"), password: secretFromEnv(args, "secret_env") };
  if (scheme === "bearer") return { kind: "bearer", token: secretFromEnv(args, "secret_env") };
  const { header } = args;
  return { kind: "apiKey", key: secretFromEnv(args, "secret_env"), ...(typeof header === "string" && header !== "" ? { headerName: header } : {}) };
}

function accessOf(args: Args): api.McpInstallationAccess | undefined {
  if (args.access === undefined) return undefined;
  const kinds = stringList(args, "access");
  return { token: kinds.includes("token"), team: kinds.includes("team"), link: kinds.includes("link") };
}

function limitsOf(args: Args, base: api.McpInstallationLimits): api.McpInstallationLimits {
  return {
    readOnly: typeof args.read_only === "boolean" ? args.read_only : base.readOnly,
    dryRun: typeof args.dry_run === "boolean" ? args.dry_run : base.dryRun,
    deniedTools: Array.isArray(args.deny_tools) ? stringList(args, "deny_tools") : base.deniedTools,
  };
}

/** Re-reads the stored profile after a tool changed it; later calls use the new session. */
function reloadSession(ctx: ToolContext): void {
  ctx.settings = settingsFor(ctx.options);
  ctx.client = new OctriClient(ctx.settings);
}

/** Writes a download into the local cache under the API's filename when that is a plain one. */
function saveDownload(projectId: string, file: { bytes: Buffer; filename: string | undefined }, fallback: string): { path: string; bytes: number } {
  const dir = join(cacheDir(), "downloads", pathSegment(projectId, SAFE_ID, "project_id"));
  mkdirSync(dir, { recursive: true });
  const name = file.filename !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file.filename) ? file.filename : fallback;
  const path = join(dir, name);
  writeFileSync(path, file.bytes);
  return { path, bytes: file.bytes.length };
}

async function dispatch(
  ctx: ToolContext,
  name: string,
  args: Args,
): Promise<unknown> {
  const { client } = ctx;

  switch (name) {
    case "octri_whoami": {
      const identity = await api.me(client);
      return {
        ...identity,
        apiUrl: ctx.settings.apiUrl,
        profile: ctx.settings.profile,
        selectedProject: ctx.settings.defaultProject ?? null,
        capabilities: {
          publish: ctx.options.allowPublish,
          delete: ctx.options.allowDelete,
          credentials: ctx.options.allowCredentials === true,
        },
      };
    }

    case "octri_list_projects":
      return { projects: await api.listProjects(client) };

    case "octri_monitoring_summary":
      return api.monitoringSummary(
        client,
        projectOf(ctx, args),
        stringArg(args, "range", "24h"),
      );

    case "octri_list_issues":
      return api.monitoringIssues(client, projectOf(ctx, args), {
        range: stringArg(args, "range", "24h"),
        limit: numberArg(args, "limit", 25),
        ...optionalString(args, "status"),
        ...optionalString(args, "level"),
      });

    case "octri_get_issue":
      return api.monitoringIssue(
        client,
        projectOf(ctx, args),
        stringArg(args, "issue_id"),
      );

    case "octri_set_issue_status":
      return api.setIssueStatus(
        client,
        projectOf(ctx, args),
        stringArg(args, "issue_id"),
        stringArg(args, "status") as "unresolved" | "resolved" | "ignored",
      );

    case "octri_query_logs":
      return api.monitoringLogs(client, projectOf(ctx, args), {
        range: stringArg(args, "range", "24h"),
        limit: numberArg(args, "limit", 50),
        ...optionalString(args, "level"),
        ...optionalString(args, "query"),
      });

    case "octri_monitoring_releases":
      return {
        releases: await api.monitoringReleases(
          client,
          projectOf(ctx, args),
          stringArg(args, "range", "24h"),
        ),
      };

    case "octri_monitoring_performance":
      return api.monitoringPerformance(
        client,
        projectOf(ctx, args),
        stringArg(args, "range", "24h"),
      );

    case "octri_list_specs":
      return { specs: await api.listSpecs(client, projectOf(ctx, args)) };

    case "octri_push_spec":
      return api.uploadSpecContent(
        client,
        projectOf(ctx, args),
        stringArg(args, "content"),
      );

    case "octri_import_spec_url":
      return api.importSpecUrl(
        client,
        projectOf(ctx, args),
        stringArg(args, "url"),
      );

    case "octri_list_languages":
      return { languages: await api.listLanguages(client) };

    case "octri_list_operations": {
      const operations = await api.listOperations(client, projectOf(ctx, args));
      // Trimmed to the fields an agent reasons about; the full objects are large.
      return {
        count: operations.length,
        operations: operations.map((op) => ({
          method: op.method,
          path: op.path,
          operationId: op.operationId,
          summary: op.summary,
          deprecated: op.deprecated,
        })),
      };
    }

    case "octri_get_sdk_settings":
      return api.getSdkSettings(client, projectOf(ctx, args));

    case "octri_set_sdk_settings": {
      const settings = args.settings;
      const revision = args.revision;
      if (typeof settings !== "object" || settings === null) {
        throw new Error("`settings` must be an object.");
      }
      if (typeof revision !== "number") {
        throw new Error(
          "`revision` must be the number read from octri_get_sdk_settings.",
        );
      }
      const projectId = projectOf(ctx, args);
      const current = await api.getSdkSettings(client, projectId);
      await api.putSdkSettings(client, projectId, {
        settings: settings as Record<string, unknown>,
        endpoints: current.sdkEndpoints,
        revision,
        ...(typeof args.version === "string" ? { version: args.version } : {}),
        ...(typeof args.changelog === "string"
          ? { changelog: args.changelog }
          : {}),
      });
      return { ok: true, revision: revision + 1 };
    }

    case "octri_validate_spec":
      return api.validateSpec(client, projectOf(ctx, args));

    case "octri_preview_sdk": {
      const files = await api.previewSdk(
        client,
        projectOf(ctx, args),
        stringArg(args, "language"),
      );
      const filter = args.path_filter;
      const selected =
        typeof filter === "string"
          ? files.filter((f) => f.path.includes(filter))
          : files;
      const includeContent = args.include_content === true;
      return {
        count: selected.length,
        files: selected.map((f) => ({
          path: f.path,
          bytes: f.content.length,
          ...(includeContent ? { content: f.content } : {}),
        })),
      };
    }

    case "octri_trigger_build": {
      const languages = stringList(args, "languages");
      if (languages.length === 0)
        throw new Error("`languages` must be a non-empty array.");
      return api.triggerBuild(client, projectOf(ctx, args), {
        languages,
        ...(typeof args.version === "string" ? { version: args.version } : {}),
      });
    }

    case "octri_list_builds": {
      const page = typeof args.page === "number" ? args.page : 1;
      return api.listBuilds(client, projectOf(ctx, args), page);
    }

    case "octri_get_build": {
      const build = await api.findBuild(
        client,
        projectOf(ctx, args),
        stringArg(args, "build_id"),
      );
      if (build === undefined)
        throw new Error("Build not found on this project.");
      return build;
    }

    case "octri_wait_for_build": {
      const timeout =
        typeof args.timeout_seconds === "number"
          ? args.timeout_seconds * 1_000
          : 30 * 60_000;
      const projectId = projectOf(ctx, args);
      const startedAt = Date.now();
      const build = await api.watchBuild(
        client,
        projectId,
        stringArg(args, "build_id"),
        { timeoutMs: timeout, intervalMs: 3_000 },
      );
      if (args.wait_for_checks !== true) return build;
      return api.waitForChecks(client, projectId, build, {
        timeoutMs: timeout - (Date.now() - startedAt),
      });
    }

    case "octri_retry_build": {
      const projectId = projectOf(ctx, args);
      const buildId = stringArg(args, "build_id");
      let languages = stringList(args, "languages");
      if (languages.length === 0) {
        const build = await api.findBuild(client, projectId, buildId);
        languages =
          build?.artifacts
            .filter((a) => a.status === "failed")
            .map((a) => a.languageId) ?? [];
        if (languages.length === 0) {
          throw new Error(
            "Nothing failed on that build; pass `languages` explicitly.",
          );
        }
      }
      await api.retryBuild(client, projectId, buildId, languages);
      return { ok: true, buildId, languages };
    }

    case "octri_fetch_artifacts":
      return fetchArtifacts(
        ctx,
        projectOf(ctx, args),
        stringArg(args, "build_id"),
        stringList(args, "languages"),
      );

    case "octri_list_generated_files": {
      const root = languageDir(
        projectOf(ctx, args),
        stringArg(args, "build_id"),
        stringArg(args, "language"),
      );
      if (!existsSync(root)) {
        throw new Error(
          "Not fetched yet. Call octri_fetch_artifacts for this build first.",
        );
      }
      const files = walk(root).map((path) => ({
        path: relative(root, path).split(sep).join("/"),
        bytes: statSync(path).size,
      }));
      return { count: files.length, files };
    }

    case "octri_read_generated_file": {
      const root = languageDir(
        projectOf(ctx, args),
        stringArg(args, "build_id"),
        stringArg(args, "language"),
      );
      const wanted = stringArg(args, "path");
      const match = walk(root).find((path) => {
        const rel = relative(root, path).split(sep).join("/");
        return rel === wanted || rel.endsWith(`/${wanted}`);
      });
      if (match === undefined)
        throw new Error(`No generated file at "${wanted}".`);

      const limit =
        typeof args.max_bytes === "number" ? args.max_bytes : 200_000;
      const content = readFileSync(match, "utf8");
      return {
        path: relative(root, match).split(sep).join("/"),
        bytes: content.length,
        truncated: content.length > limit,
        content: content.slice(0, limit),
      };
    }

    case "octri_diff_builds":
      return diffBuilds(
        projectOf(ctx, args),
        stringArg(args, "from_build_id"),
        stringArg(args, "to_build_id"),
        typeof args.language === "string" ? args.language : undefined,
      );

    case "octri_list_doc_pages":
      return { pages: await api.listDocPages(client, projectOf(ctx, args)) };

    case "octri_get_doc_page":
      return api.getDocPage(
        client,
        projectOf(ctx, args),
        stringArg(args, "slug"),
      );

    case "octri_list_mcp_tools":
      return { tools: await api.listMcpTools(client, projectOf(ctx, args)) };

    case "octri_list_sdk_repos":
      return { repos: await api.listRepos(client, projectOf(ctx, args)) };

    // ── The project's own MCP server ─────────────────────────────────────────

    case "octri_get_mcp_permissions":
      return api.getMcpOwnerTools(client, projectOf(ctx, args));

    case "octri_set_mcp_permission": {
      const policy = args.policy;
      if (policy !== undefined && policy !== "auto" && policy !== "confirm" && policy !== "off") {
        throw new Error("`policy` must be auto, confirm or off.");
      }
      if (policy === undefined && typeof args.destructive !== "boolean") {
        throw new Error("Pass `policy`, `destructive`, or both.");
      }
      const { tool, entry, policiesRevision } = await api.setMcpToolPolicy(
        client,
        projectOf(ctx, args),
        stringArg(args, "tool"),
        {
          ...(policy === undefined ? {} : { policy }),
          ...optionalBoolean(args, "destructive"),
        },
      );
      return { tool: tool.name, slug: tool.slug, ...entry, policiesRevision };
    }

    case "octri_mcp_usage":
      return api.getMcpUsage(client, projectOf(ctx, args), numberArg(args, "days", 30));

    case "octri_list_mcp_calls":
      return { calls: await api.listMcpCalls(client, projectOf(ctx, args)) };

    case "octri_get_mcp_package":
      return api.getMcpPackage(client, projectOf(ctx, args));

    // ── Docs IA ──────────────────────────────────────────────────────────────

    case "octri_list_redirects":
      return api.getRedirects(client, projectOf(ctx, args));

    case "octri_set_redirects":
      return api.putRedirects(
        client,
        projectOf(ctx, args),
        objectList(args, "redirects") as unknown as api.DocsRedirect[],
      );

    case "octri_get_docs_home":
      return api.getDocsHome(client, projectOf(ctx, args));

    case "octri_set_docs_home": {
      const guideId = args.guide_id;
      if (guideId !== null && (typeof guideId !== "string" || guideId === "")) {
        throw new Error("`guide_id` is a guide id, or null for no home page.");
      }
      return api.putDocsHome(
        client,
        projectOf(ctx, args),
        guideId,
        typeof args.hide_sidebar === "boolean" ? args.hide_sidebar : undefined,
      );
    }

    case "octri_set_nav_buttons":
      return {
        buttons: await api.putNavButtons(
          client,
          projectOf(ctx, args),
          objectList(args, "buttons").map((b) => ({
            label: String(b.label ?? ""),
            url: String(b.url ?? ""),
            style: (b.style ?? "plain") as api.NavButtonStyle,
          })),
        ),
      };

    case "octri_get_docs_nav":
      return api.getNav(client, projectOf(ctx, args));

    case "octri_set_docs_nav":
      return api.putNavTabs(client, projectOf(ctx, args), objectList(args, "tabs"));

    case "octri_get_docs_settings":
      return api.getDocsSettings(client, projectOf(ctx, args));

    case "octri_set_docs_settings": {
      const patch: api.DocsSettingsPatch = {};
      for (const section of ["theme", "seo", "socials"] as const) {
        const value = objectArg(args, section);
        if (value !== undefined) patch[section] = value;
      }
      if (typeof args.feedback_enabled === "boolean") patch.feedbackEnabled = args.feedback_enabled;
      if (typeof args.suggest_edits_enabled === "boolean") patch.suggestEditsEnabled = args.suggest_edits_enabled;
      if (typeof args.raise_issue_enabled === "boolean") patch.raiseIssueEnabled = args.raise_issue_enabled;
      if (Object.keys(patch).length === 0) {
        throw new Error(
          "Send at least one of theme, seo, socials, feedback_enabled, suggest_edits_enabled or raise_issue_enabled.",
        );
      }
      const saved = await api.updateDocsSettings(client, projectOf(ctx, args), patch);
      // Theme and SEO keys the API does not know are dropped without an error.
      const ignored = (["theme", "seo"] as const).flatMap((section) =>
        Object.keys(patch[section] ?? {})
          .filter((key) => !(key in saved[section]))
          .map((key) => `${section}.${key}`),
      );
      return { ...saved, ...(ignored.length > 0 ? { ignored } : {}) };
    }

    case "octri_get_playground":
      return api.getPlayground(client, projectOf(ctx, args));

    case "octri_set_playground": {
      const projectId = projectOf(ctx, args);
      const auth = objectArg(args, "default_auth");
      const patch: Partial<api.PlaygroundSettings> = {
        ...optionalBoolean(args, "enabled"),
        ...(typeof args.base_url === "string" ? { baseUrl: args.base_url } : {}),
        ...(Array.isArray(args.allowed_origins)
          ? { allowedOrigins: stringList(args, "allowed_origins") }
          : {}),
        ...(typeof args.request_timeout_ms === "number"
          ? { requestTimeoutMs: args.request_timeout_ms }
          : {}),
      };
      if (auth !== undefined) {
        const current = await api.getPlayground(client, projectId);
        patch.defaultAuth = {
          type: typeof auth.type === "string" ? auth.type : current.playground.defaultAuth.type,
          headerName:
            typeof auth.header_name === "string"
              ? auth.header_name
              : current.playground.defaultAuth.headerName,
        };
      }
      return api.updatePlayground(client, projectId, patch);
    }

    case "octri_get_custom_code":
      return { customCode: await api.getCustomCode(client, projectOf(ctx, args)) };

    case "octri_set_custom_code":
      return {
        customCode: await api.updateCustomCode(client, projectOf(ctx, args), {
          ...optionalBoolean(args, "enabled"),
          ...(typeof args.css === "string" ? { css: args.css } : {}),
          ...(typeof args.head_html === "string" ? { headHtml: args.head_html } : {}),
          ...(typeof args.body_end_html === "string" ? { bodyEndHtml: args.body_end_html } : {}),
        }),
      };

    // ── Docs: custom components ──────────────────────────────────────────────

    case "octri_list_components":
      return { components: await api.listComponents(client, projectOf(ctx, args)) };

    case "octri_get_component": {
      const projectId = projectOf(ctx, args);
      const ref = stringArg(args, "component");
      const found = await api.findComponent(client, projectId, ref);
      if (found === undefined) throw new Error(`No component named "${ref}".`);
      return api.getComponent(client, projectId, found.id);
    }

    case "octri_save_component": {
      const mdx = args.source_type === "mdx";
      const source = stringArg(args, "source");
      const props = objectList(args, "props");
      return api.saveComponent(client, projectOf(ctx, args), stringArg(args, "name"), {
        sourceType: mdx ? "mdx" : "visual",
        ...(mdx ? { sourceMdx: source } : { sourceJsx: source }),
        ...(typeof args.description === "string" ? { description: args.description } : {}),
        ...(typeof args.custom_css === "string" ? { customCss: args.custom_css } : {}),
        ...(props.length > 0 ? { props: props as unknown as api.ComponentProp[] } : {}),
      });
    }

    // ── Draft endpoints ──────────────────────────────────────────────────────

    case "octri_list_draft_endpoints":
      return { drafts: await api.listDraftEndpoints(client, projectOf(ctx, args)) };

    case "octri_add_draft_endpoint":
      return api.createDraftEndpoint(client, projectOf(ctx, args), {
        method: stringArg(args, "method").toUpperCase(),
        path: stringArg(args, "path"),
        summary: stringArg(args, "summary"),
        ...optionalString(args, "description"),
      });

    case "octri_mark_endpoint_deletion":
      return api.markEndpointDeletion(client, projectOf(ctx, args), {
        method: stringArg(args, "method").toUpperCase(),
        path: stringArg(args, "path"),
      });

    case "octri_update_draft_endpoint":
      return api.updateDraftEndpoint(
        client,
        projectOf(ctx, args),
        stringArg(args, "draft_id"),
        { ...optionalString(args, "summary"), ...optionalString(args, "description") },
      );

    case "octri_discard_draft_endpoint":
      await api.discardDraftEndpoint(
        client,
        projectOf(ctx, args),
        stringArg(args, "draft_id"),
      );
      return { ok: true };

    case "octri_publish_draft_endpoints":
      return api.publishDraftEndpoints(
        client,
        projectOf(ctx, args),
        typeof args.commit_to_github === "boolean" ? args.commit_to_github : undefined,
      );

    // ── Webhooks ─────────────────────────────────────────────────────────────

    case "octri_list_webhooks":
      return { webhooks: await api.listWebhooks(client, projectOf(ctx, args)) };

    case "octri_list_webhook_events":
      return { events: await api.listWebhookEvents(client, projectOf(ctx, args)) };

    case "octri_create_webhook": {
      const type = stringArg(args, "type", "generic");
      if (type !== "slack" && type !== "discord" && type !== "teams" && type !== "generic") {
        throw new Error("`type` must be slack, discord, teams or generic.");
      }
      return api.createWebhook(client, projectOf(ctx, args), {
        type,
        url: stringArg(args, "url"),
        events: stringList(args, "events"),
        label: stringArg(args, "label"),
      });
    }

    case "octri_update_webhook": {
      const events = stringList(args, "events");
      return api.updateWebhook(client, projectOf(ctx, args), stringArg(args, "webhook_id"), {
        ...optionalString(args, "url"),
        ...optionalString(args, "label"),
        ...(events.length > 0 ? { events } : {}),
        ...optionalBoolean(args, "enabled"),
      });
    }

    case "octri_test_webhook":
      return api.testWebhook(client, projectOf(ctx, args), stringArg(args, "webhook_id"));

    case "octri_list_webhook_deliveries": {
      const status = args.status;
      return api.listWebhookDeliveries(
        client,
        projectOf(ctx, args),
        stringArg(args, "webhook_id"),
        {
          limit: numberArg(args, "limit", 25),
          ...(status === "success" || status === "failure" ? { status } : {}),
        },
      );
    }

    // ── Spec source, converter, quickstart ───────────────────────────────────

    case "octri_get_spec_source": {
      const source = await api.getAuditSource(client, projectOf(ctx, args));
      const limit = numberArg(args, "max_bytes", 200_000);
      return {
        specId: source.specId,
        ignored: source.ignored,
        bytes: source.content.length,
        truncated: source.content.length > limit,
        content: source.content.slice(0, limit),
      };
    }

    case "octri_get_converter_status": {
      // The spec text belongs to octri_get_spec_source; this answers "was it converted".
      const { content, ...status } = await api.getConverterSource(client, projectOf(ctx, args));
      return { ...status, specBytes: content?.length ?? 0 };
    }

    case "octri_import_conversion": {
      const projectId = projectOf(ctx, args);
      const expected =
        typeof args.expected_spec_id === "string" && args.expected_spec_id !== ""
          ? args.expected_spec_id
          : (await api.getConverterSource(client, projectId)).specId;
      return api.importConversion(client, projectId, stringArg(args, "report_json"), expected);
    }

    case "octri_get_quickstart": {
      const bundle = await api.getSdkSettings(client, projectOf(ctx, args));
      return { quickstart: api.quickstartSlugs(bundle.sdkEndpoints) };
    }

    case "octri_set_quickstart":
      return api.setQuickstart(
        client,
        projectOf(ctx, args),
        stringArg(args, "endpoint"),
        args.on !== false,
      );

    // ── GitHub docs ──────────────────────────────────────────────────────────

    case "octri_list_github_docs_files": {
      const projectId = projectOf(ctx, args);
      const [status, listing] = await Promise.all([
        api.githubStatus(client, projectId),
        api.listGithubDocsFiles(client, projectId),
      ]);
      return { docsSync: status.docsSync ?? null, ...listing };
    }

    case "octri_read_github_docs_files":
      return api.readGithubDocsFiles(client, projectOf(ctx, args), stringList(args, "paths"));

    case "octri_set_github_docs_sync": {
      const projectId = projectOf(ctx, args);
      if (typeof args.enabled !== "boolean") throw new Error("`enabled` is required.");
      const folder =
        typeof args.folder === "string"
          ? args.folder
          : ((await api.githubStatus(client, projectId)).docsSync?.folder ?? "");
      const status = await api.setGithubDocsSync(client, projectId, args.enabled, folder);
      return { docsSync: status.docsSync ?? null };
    }

    case "octri_publish_docs_nav": {
      if (!ctx.options.allowPublish) {
        throw new Error("Publishing is disabled. Restart with --allow-publish.");
      }
      return api.publishNav(client, projectOf(ctx, args));
    }

    case "octri_publish_mcp_package": {
      if (!ctx.options.allowPublish) {
        throw new Error("Publishing is disabled. Restart with --allow-publish.");
      }
      const version = args.version;
      return api.publishMcpPackage(
        client,
        projectOf(ctx, args),
        typeof version === "string" && version !== "" ? version : undefined,
        args.registry === "pypi" ? "pypi" : "npm",
      );
    }

    case "octri_delete_component": {
      if (!ctx.options.allowDelete) {
        throw new Error("Deletion is disabled. Restart with --allow-delete.");
      }
      const projectId = projectOf(ctx, args);
      const ref = stringArg(args, "component");
      const found = await api.findComponent(client, projectId, ref);
      if (found === undefined) throw new Error(`No component named "${ref}".`);
      await api.deleteComponent(client, projectId, found.id);
      return { ok: true, id: found.id, name: found.name };
    }

    case "octri_delete_webhook": {
      if (!ctx.options.allowDelete) {
        throw new Error("Deletion is disabled. Restart with --allow-delete.");
      }
      await api.deleteWebhook(client, projectOf(ctx, args), stringArg(args, "webhook_id"));
      return { ok: true };
    }

    case "octri_publish_build": {
      if (!ctx.options.allowPublish) {
        throw new Error(
          "Publishing is disabled. Restart with --allow-publish.",
        );
      }
      const mode = args.mode === "release" ? "release" : "pack";
      const languages = stringList(args, "languages");
      return api.publishBuild(
        client,
        projectOf(ctx, args),
        stringArg(args, "build_id"),
        { mode, ...(languages.length > 0 ? { languages } : {}) },
      );
    }

    case "octri_delete_spec": {
      if (!ctx.options.allowDelete) {
        throw new Error("Deletion is disabled. Restart with --allow-delete.");
      }
      await api.deleteSpec(
        client,
        projectOf(ctx, args),
        stringArg(args, "spec_id"),
      );
      return { ok: true };
    }

    // ── The hosted MCP server as it runs ─────────────────────────────────────

    case "octri_get_mcp_domain":
      return api.getMcpDomain(client, projectOf(ctx, args));

    case "octri_verify_mcp_domain":
      return api.verifyMcpDomain(client, projectOf(ctx, args));

    case "octri_list_mcp_installations":
      return { installations: (await api.listMcpInstallations(client, projectOf(ctx, args))).map(installationForAgent) };

    case "octri_restrict_mcp_installation": {
      const projectId = projectOf(ctx, args);
      const id = stringArg(args, "installation_id");
      const current = (await api.listMcpInstallations(client, projectId)).find((i) => i.id === id);
      if (current === undefined) throw new Error(`No installation ${id}.`);
      // Each limit can only move toward safer: an argument of false is ignored.
      const limits = {
        readOnly: current.limits.readOnly || args.read_only === true,
        dryRun: current.limits.dryRun || args.dry_run === true,
        deniedTools: [...new Set([...current.limits.deniedTools, ...stringList(args, "deny_tools")])],
      };
      const unchanged =
        limits.readOnly === current.limits.readOnly &&
        limits.dryRun === current.limits.dryRun &&
        limits.deniedTools.length === current.limits.deniedTools.length;
      if (unchanged) return { installation: installationForAgent(current), changed: false };
      const { installation } = await api.updateMcpInstallation(client, projectId, id, { limits });
      return { installation: installationForAgent(installation), changed: true };
    }

    case "octri_list_mcp_connections": {
      const projectId = projectOf(ctx, args);
      if (args.mine === true) return { connections: await api.listOwnMcpConnections(client, projectId) };
      const installationId = args.installation_id;
      if (typeof installationId === "string" && installationId !== "") {
        return { connections: await api.listMcpInstallationConnections(client, projectId, installationId) };
      }
      return { connections: await api.listMcpConnections(client, projectId) };
    }

    case "octri_list_mcp_audit": {
      const outcome = enumArg(args, "outcome", api.MCP_AUDIT_OUTCOMES);
      const source = enumArg(args, "source", api.MCP_AUDIT_SOURCES);
      return api.getMcpAudit(client, projectOf(ctx, args), {
        ...optionalString(args, "tool"),
        ...optionalString(args, "who"),
        ...optionalString(args, "from"),
        ...optionalString(args, "to"),
        ...optionalString(args, "cursor"),
        ...(outcome === undefined ? {} : { outcome }),
        ...(source === undefined ? {} : { source }),
        limit: Math.min(Math.max(Math.trunc(numberArg(args, "limit", 50)), 1), 200),
      });
    }

    case "octri_get_mcp_changes":
      return api.getMcpChanges(client, projectOf(ctx, args));

    case "octri_get_mcp_history": {
      const projectId = projectOf(ctx, args);
      if (typeof args.seq === "number") {
        const seq = Math.trunc(args.seq);
        const [history, artifacts, preview] = await Promise.all([
          api.getMcpHistory(client, projectId, { before: seq + 1, limit: 1 }),
          api.getMcpSnapshotArtifacts(client, projectId, seq),
          api.previewMcpRollback(client, projectId, seq),
        ]);
        const entry = history.entries.find((e) => e.seq === seq);
        if (entry === undefined) throw new Error(`No publish #${seq} in this project's history.`);
        return { entry, artifacts: artifacts.artifacts, rollback: preview };
      }
      return api.getMcpHistory(client, projectId, {
        limit: Math.min(Math.max(Math.trunc(numberArg(args, "limit", 20)), 1), 200),
        ...(typeof args.before === "number" ? { before: Math.trunc(args.before) } : {}),
      });
    }

    case "octri_rollback_mcp": {
      if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
      const projectId = projectOf(ctx, args);
      if (typeof args.seq !== "number") throw new Error("`seq` is the publish to roll back to.");
      const seq = Math.trunc(args.seq);
      const registries = Array.isArray(args.republish) ? args.republish : [];
      for (const registry of registries) {
        if (registry !== "npm" && registry !== "pypi") throw new Error("`republish` takes npm, pypi or both.");
      }
      const preview = await api.previewMcpRollback(client, projectId, seq);
      return api.rollbackMcp(client, projectId, seq, {
        revision: preview.revision,
        ...(registries.length > 0 ? { republish: { npm: registries.includes("npm"), pypi: registries.includes("pypi") } } : {}),
      });
    }

    case "octri_get_mcp_outages":
      return api.getMcpOutages(client, projectOf(ctx, args));

    case "octri_get_mcp_quality":
      return api.getMcpQuality(client, projectOf(ctx, args));

    case "octri_set_mcp_finding_ignored": {
      if (typeof args.ignored !== "boolean") throw new Error("`ignored` must be true or false.");
      const { report, ignored } = await api.setMcpQualityIgnored(client, projectOf(ctx, args), stringArg(args, "key"), args.ignored);
      return { score: report.score, grade: report.grade, ignored };
    }

    case "octri_set_mcp_domain": {
      if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
      return api.setMcpDomain(client, projectOf(ctx, args), stringArg(args, "hostname"));
    }

    case "octri_remove_mcp_domain": {
      if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
      return api.removeMcpDomain(client, projectOf(ctx, args));
    }

    case "octri_revoke_mcp_installation": {
      if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
      await api.revokeMcpInstallation(client, projectOf(ctx, args), stringArg(args, "installation_id"));
      return { ok: true };
    }

    case "octri_revoke_mcp_connection": {
      if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
      const projectId = projectOf(ctx, args);
      if (args.all === true) return api.revokeAllMcpConnections(client, projectId);
      const grantId = stringArg(args, "grant_id");
      const installationId = args.installation_id;
      if (typeof installationId === "string" && installationId !== "") {
        await api.revokeMcpInstallationConnection(client, projectId, installationId, grantId);
      } else {
        await api.revokeMcpConnection(client, projectId, grantId);
      }
      return { ok: true };
    }

    // ── Status page, SLOs, docs releases ─────────────────────────────────────

    case "octri_list_incidents":
      return { incidents: await api.listIncidents(client, projectOf(ctx, args)) };

    case "octri_list_announcements":
      return { announcements: await api.listAnnouncements(client, projectOf(ctx, args)) };

    case "octri_create_incident": {
      if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
      const status = enumArg(args, "status", api.INCIDENT_STATUSES);
      const impact = enumArg(args, "impact", api.INCIDENT_IMPACTS);
      const checks = stringList(args, "affected_check_ids");
      return api.createIncident(client, projectOf(ctx, args), {
        title: stringArg(args, "title"),
        body: stringArg(args, "body"),
        ...(status === undefined ? {} : { status }),
        ...(impact === undefined ? {} : { impact }),
        ...(checks.length === 0 ? {} : { affectedCheckIds: checks }),
      });
    }

    case "octri_post_incident_update": {
      if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
      const status = enumArg(args, "status", api.INCIDENT_STATUSES);
      return api.addIncidentUpdate(client, projectOf(ctx, args), stringArg(args, "incident_id"), {
        body: stringArg(args, "body"),
        ...(status === undefined ? {} : { status }),
      });
    }

    case "octri_update_incident": {
      if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
      const impact = enumArg(args, "impact", api.INCIDENT_IMPACTS);
      const change = {
        ...optionalString(args, "title"),
        ...(impact === undefined ? {} : { impact }),
        ...(Array.isArray(args.affected_check_ids) ? { affectedCheckIds: stringList(args, "affected_check_ids") } : {}),
      };
      if (Object.keys(change).length === 0) throw new Error("Pass `title`, `impact` or `affected_check_ids`.");
      return api.updateIncident(client, projectOf(ctx, args), stringArg(args, "incident_id"), change);
    }

    case "octri_save_announcement": {
      if (!ctx.options.allowPublish) throw new Error("Publishing is disabled. Restart with --allow-publish.");
      const level = enumArg(args, "level", api.ANNOUNCEMENT_LEVELS);
      // A string sets the edge of the window; null clears it; absent leaves it.
      const edge = (key: string): string | null | undefined => {
        const value = args[key];
        return value === null || typeof value === "string" ? value : undefined;
      };
      const startsAt = edge("starts_at");
      const endsAt = edge("ends_at");
      const fields = {
        ...optionalString(args, "body"),
        ...(level === undefined ? {} : { level }),
        ...(startsAt === undefined ? {} : { startsAt }),
        ...(endsAt === undefined ? {} : { endsAt }),
      };
      const projectId = projectOf(ctx, args);
      const id = args.announcement_id;
      if (typeof id === "string" && id !== "") {
        const change = { ...optionalString(args, "title"), ...fields };
        if (Object.keys(change).length === 0) throw new Error("Pass a field to change: title, body, level, starts_at or ends_at.");
        return api.updateAnnouncement(client, projectId, id, change);
      }
      return api.createAnnouncement(client, projectId, { title: stringArg(args, "title"), ...fields });
    }

    case "octri_delete_incident": {
      if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
      return api.deleteIncident(client, projectOf(ctx, args), stringArg(args, "incident_id"));
    }

    case "octri_delete_announcement": {
      if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
      return api.deleteAnnouncement(client, projectOf(ctx, args), stringArg(args, "announcement_id"));
    }

    case "octri_list_slos": {
      const range = stringArg(args, "range", "24h");
      const { transactions } = await api.monitoringPerformance(client, projectOf(ctx, args), range, api.PERFORMANCE_MAX_TRANSACTIONS);
      return {
        range,
        slos: transactions.filter((t) => t.slo !== undefined),
        note: `A target appears only while its transaction has traffic in the window, among the ${api.PERFORMANCE_MAX_TRANSACTIONS} busiest.`,
      };
    }

    case "octri_set_slo": {
      const p95 = args.max_p95_ms;
      const errorRate = args.max_error_rate;
      if (typeof p95 !== "number" && typeof errorRate !== "number") {
        throw new Error("Pass `max_p95_ms`, `max_error_rate`, or both.");
      }
      if (typeof errorRate === "number" && (errorRate < 0 || errorRate > 1)) {
        throw new Error("`max_error_rate` is a fraction from 0 to 1: 0.01 is 1%.");
      }
      const slo = {
        transaction: stringArg(args, "transaction"),
        ...(typeof p95 === "number" ? { maxP95Ms: p95 } : {}),
        ...(typeof errorRate === "number" ? { maxErrorRate: errorRate } : {}),
      };
      await api.setSlo(client, projectOf(ctx, args), slo);
      return { ok: true, ...slo };
    }

    case "octri_delete_slo": {
      if (!ctx.options.allowDelete) throw new Error("Deletion is disabled. Restart with --allow-delete.");
      const transaction = stringArg(args, "transaction");
      await api.deleteSlo(client, projectOf(ctx, args), transaction);
      return { ok: true, transaction };
    }

    case "octri_list_docs_releases":
      return api.listDocsReleases(
        client,
        projectOf(ctx, args),
        Math.max(Math.trunc(numberArg(args, "page", 1)), 1),
        Math.min(Math.max(Math.trunc(numberArg(args, "limit", 10)), 1), 50),
      );

    // ── Projects, specs and builds ───────────────────────────────────────────

    case "octri_get_project":
      return api.getProject(client, projectOf(ctx, args));

    case "octri_create_project":
      return api.createProject(client, { name: stringArg(args, "name"), ...optionalString(args, "description") });

    case "octri_get_spec_status":
      return api.specStatus(client, projectOf(ctx, args), stringArg(args, "spec_id"));

    case "octri_download_conversion_report": {
      const projectId = projectOf(ctx, args);
      const { conversionArtifactId } = await api.getConverterSource(client, projectId);
      if (conversionArtifactId === null) throw new Error("The current spec was not imported from the converter.");
      return saveDownload(projectId, await api.downloadConversionReport(client, projectId, conversionArtifactId), "conversion-report.json");
    }

    case "octri_audit_sdk":
      return api.auditSdk(client, projectOf(ctx, args));

    case "octri_apply_audit_finding":
      return api.applyAuditFinding(client, projectOf(ctx, args), stringArg(args, "key"), args.input);

    case "octri_ignore_audit_finding":
      return api.ignoreAuditFinding(client, projectOf(ctx, args), stringArg(args, "key"), args.ignored !== false);

    case "octri_list_build_artifacts":
      return { artifacts: await api.listArtifacts(client, projectOf(ctx, args), stringArg(args, "build_id")) };

    case "octri_get_build_stats": {
      const { total, builds } = await api.listBuilds(client, projectOf(ctx, args), 1);
      return { total, ...api.buildHealth(builds) };
    }

    case "octri_get_job_summary":
      return api.jobSummary(client, projectOf(ctx, args));

    case "octri_get_job":
      return api.getJob(client, projectOf(ctx, args), stringArg(args, "job_id"));

    // ── Organisation ─────────────────────────────────────────────────────────

    case "octri_list_orgs":
      return { orgs: await api.listOrgs(client) };

    case "octri_get_org":
      return api.getOrg(client, await orgOf(ctx, args));

    case "octri_get_org_usage":
      return api.orgUsage(client, await orgOf(ctx, args));

    case "octri_get_billing":
      return api.billingStatus(client, await orgOf(ctx, args));

    case "octri_list_invoices":
      return { invoices: await api.listInvoices(client, await orgOf(ctx, args)) };

    case "octri_list_members":
      return { members: await api.listMembers(client, await orgOf(ctx, args)) };

    case "octri_list_invites":
      return { invites: await api.listInvites(client, await orgOf(ctx, args)) };

    case "octri_list_api_keys":
      return { keys: await api.listApiKeys(client) };

    case "octri_remove_member": {
      requireDelete(ctx);
      const userId = stringArg(args, "user_id");
      await api.removeMember(client, await orgOf(ctx, args), userId);
      return { removed: userId };
    }

    case "octri_revoke_invite": {
      requireDelete(ctx);
      const inviteId = stringArg(args, "invite_id");
      await api.revokeInvite(client, await orgOf(ctx, args), inviteId);
      return { revoked: inviteId };
    }

    case "octri_revoke_api_key": {
      requireDelete(ctx);
      const keyId = stringArg(args, "key_id");
      await api.revokeApiKey(client, keyId);
      return { revoked: keyId };
    }

    // ── GitHub ───────────────────────────────────────────────────────────────

    case "octri_get_github_status":
      return api.githubStatus(client, projectOf(ctx, args));

    case "octri_get_github_app_status":
      return api.githubAppStatus(client, projectOf(ctx, args));

    case "octri_sync_github_spec":
      return api.githubSyncNow(client, projectOf(ctx, args));

    case "octri_set_github_auto_sync":
      if (typeof args.enabled !== "boolean") throw new Error("`enabled` is required.");
      return api.githubSyncToggle(client, projectOf(ctx, args), args.enabled);

    case "octri_disconnect_github":
      requireDelete(ctx);
      return api.githubDisconnect(client, projectOf(ctx, args));

    // ── Monitoring ───────────────────────────────────────────────────────────

    case "octri_get_monitoring_status":
      return api.monitoringConnection(client, projectOf(ctx, args));

    case "octri_set_monitoring_enabled":
      if (typeof args.enabled !== "boolean") throw new Error("`enabled` is required.");
      return api.setMonitoringEnabled(client, projectOf(ctx, args), args.enabled);

    case "octri_get_monitoring_config": {
      const { token: _token, ...config } = await api.monitoringSdkConfig(client, projectOf(ctx, args));
      return config;
    }

    case "octri_send_monitoring_test_event":
      return api.sendMonitoringTestEvent(client, projectOf(ctx, args));

    case "octri_comment_on_issue":
      return api.commentOnIssue(client, projectOf(ctx, args), stringArg(args, "issue_id"), stringArg(args, "body"));

    case "octri_list_traces":
      return api.monitoringTraces(client, projectOf(ctx, args), {
        range: stringArg(args, "range", "24h"),
        limit: numberArg(args, "limit", 25),
      });

    case "octri_get_trace":
      return api.monitoringTrace(client, projectOf(ctx, args), stringArg(args, "trace_id"));

    case "octri_list_monitoring_artifacts": {
      const kind = enumArg(args, "kind", ["sourcemaps", "source-files"] as const);
      if (kind === undefined) throw new Error("`kind` is required.");
      const release = args.release;
      return { artifacts: await api.monitoringArtifacts(client, projectOf(ctx, args), kind, typeof release === "string" ? release : undefined) };
    }

    case "octri_upload_monitoring_files": {
      requirePublish(ctx);
      const kind = enumArg(args, "kind", ["sourcemaps", "sources"] as const);
      if (kind === undefined) throw new Error("`kind` is required.");
      const paths = stringList(args, "paths");
      if (paths.length === 0) throw new Error("`paths` must be a non-empty array.");
      const config = await api.monitoringSdkConfig(client, projectOf(ctx, args));
      if (config.token === undefined) throw new Error("This project has no ingest token. Turn monitoring on first.");
      const upload = kind === "sourcemaps" ? uploadSourceMaps : uploadSourceFiles;
      return upload({
        url: config.baseUrl,
        token: config.token,
        environment: config.environment,
        release: stringArg(args, "release"),
        paths,
        dryRun: args.dry_run === true,
      });
    }

    case "octri_list_alerts":
      return { alerts: await api.monitoringAlerts(client, projectOf(ctx, args)) };

    case "octri_create_alert": {
      const channel = enumArg(args, "channel", ["webhook", "slack", "discord", "teams", "pagerduty", "opsgenie"] as const) ?? "webhook";
      return api.createMonitoringAlert(client, projectOf(ctx, args), {
        name: stringArg(args, "name"),
        kind: enumArg(args, "kind", ["threshold", "new_issue", "regression"] as const) ?? "threshold",
        threshold: numberArg(args, "threshold", 10),
        windowMinutes: numberArg(args, "window_minutes", 15),
        channel:
          channel === "pagerduty"
            ? { type: channel, routingKey: stringArg(args, "routing_key") }
            : channel === "opsgenie"
              ? { type: channel, apiKey: stringArg(args, "api_key"), region: enumArg(args, "region", ["us", "eu"] as const) ?? "us" }
              : { type: channel, url: stringArg(args, "url") },
        ...optionalString(args, "query"),
      });
    }

    case "octri_delete_alert":
      requireDelete(ctx);
      return api.deleteMonitoringAlert(client, projectOf(ctx, args), stringArg(args, "alert_id"));

    case "octri_evaluate_alerts":
      return api.evaluateMonitoringAlerts(client, projectOf(ctx, args));

    case "octri_list_checks":
      return { checks: await api.monitoringChecks(client, projectOf(ctx, args)) };

    case "octri_run_check":
      return api.runMonitoringCheck(client, projectOf(ctx, args), stringArg(args, "check_id"));

    case "octri_generate_checks":
      return api.generateMonitoringChecks(client, projectOf(ctx, args), {
        ...(typeof args.base_url === "string" ? { baseUrl: args.base_url } : {}),
        ...(typeof args.interval_minutes === "number" ? { intervalMinutes: args.interval_minutes } : {}),
      });

    case "octri_get_incident": {
      const id = stringArg(args, "incident_id");
      const incident = (await api.listIncidents(client, projectOf(ctx, args))).find((i) => i.id === id);
      if (incident === undefined) throw new Error(`No incident ${id}.`);
      return incident;
    }

    // ── Docs ─────────────────────────────────────────────────────────────────

    case "octri_translations_status": {
      const locale = typeof args.locale === "string" && args.locale !== "" ? args.locale : undefined;
      const coverage = await api.translationCoverage(client, projectOf(ctx, args), locale);
      return {
        sourceLocale: coverage.sourceLocale,
        languages: api.summariseCoverage(coverage),
        ...(locale !== undefined ? { rows: coverage.rows } : {}),
      };
    }

    case "octri_translate_docs": {
      const projectId = projectOf(ctx, args);
      const scope = enumArg(args, "scope", ["missing", "stale", "all"] as const) ?? "missing";
      const publish = args.publish === true;
      if (publish) requirePublish(ctx);
      const body: api.TranslationRunBody = {
        locale: stringArg(args, "locale"),
        scope: scope === "all" ? "language" : scope,
        ...(publish ? { publish: true } : {}),
      };
      const estimate = await api.estimateTranslation(client, projectId, body);
      const nothing = api.nothingToTranslate(estimate);
      if (args.confirm !== true || nothing) {
        return { estimate, started: false, ...(nothing ? { note: "Nothing to translate." } : {}) };
      }
      const short = api.unaffordableRun(estimate);
      if (short !== null) throw new Error(short);
      return { estimate, started: true, ...(await api.startTranslation(client, projectId, body)) };
    }

    case "octri_generate_doc_pages": {
      const clearOverrides = args.clear_overrides === true;
      if (clearOverrides) requireDelete(ctx);
      return api.generateDocPages(client, projectOf(ctx, args), args.all === true ? "all" : "missing", clearOverrides);
    }

    case "octri_regenerate_doc_page":
      return api.regenerateDocPage(client, projectOf(ctx, args), stringArg(args, "page_id"));

    case "octri_set_doc_page_title":
      return api.setDocPageTitle(client, projectOf(ctx, args), stringArg(args, "page_id"), stringArg(args, "title"));

    case "octri_publish_doc_page":
      requirePublish(ctx);
      return api.publishDocPageDraft(client, projectOf(ctx, args), stringArg(args, "page_id"));

    case "octri_list_docs_changelog":
      return api.listChangelog(client, projectOf(ctx, args), numberArg(args, "limit", 20));

    case "octri_list_guides":
      return { guides: await api.listGuides(client, projectOf(ctx, args)) };

    case "octri_get_guide":
      return api.getGuide(client, projectOf(ctx, args), stringArg(args, "guide_id"));

    case "octri_create_guide":
      return api.createGuide(client, projectOf(ctx, args), {
        title: stringArg(args, "title"),
        slug: stringArg(args, "slug"),
        bodyMdx: typeof args.body_mdx === "string" ? args.body_mdx : "",
        ...(typeof args.group_id === "string" && args.group_id !== "" ? { groupId: args.group_id } : {}),
      });

    case "octri_update_guide": {
      const changes = {
        ...optionalString(args, "title"),
        ...optionalString(args, "slug"),
        ...(typeof args.body_mdx === "string" ? { bodyMdx: args.body_mdx } : {}),
      };
      if (Object.keys(changes).length === 0) throw new Error("Name at least one of `title`, `slug` or `body_mdx` to change.");
      return api.updateGuide(client, projectOf(ctx, args), stringArg(args, "guide_id"), changes);
    }

    case "octri_publish_guide":
      requirePublish(ctx);
      return api.publishGuide(client, projectOf(ctx, args), stringArg(args, "guide_id"));

    case "octri_get_docs_domain":
      return api.getCustomDomain(client, projectOf(ctx, args));

    case "octri_set_docs_domain":
      requirePublish(ctx);
      return api.setCustomDomain(client, projectOf(ctx, args), stringArg(args, "hostname"));

    case "octri_verify_docs_domain":
      return api.verifyCustomDomain(client, projectOf(ctx, args));

    case "octri_remove_docs_domain":
      requireDelete(ctx);
      return api.removeCustomDomain(client, projectOf(ctx, args));

    case "octri_list_docs_versions":
      return { versions: await api.listVersions(client, projectOf(ctx, args)) };

    case "octri_label_docs_version":
      return api.labelVersion(client, projectOf(ctx, args), stringArg(args, "spec_id"), stringArg(args, "label"));

    case "octri_publish_docs_version":
      requirePublish(ctx);
      return api.publishVersion(client, projectOf(ctx, args), stringArg(args, "spec_id"));

    case "octri_unpublish_docs_version":
      requirePublish(ctx);
      return api.unpublishVersion(client, projectOf(ctx, args), stringArg(args, "spec_id"));

    case "octri_set_default_docs_version":
      requirePublish(ctx);
      return api.setDefaultVersion(client, projectOf(ctx, args), stringArg(args, "spec_id"));

    case "octri_list_builtin_components":
      return { components: await api.listBuiltInComponents(client, projectOf(ctx, args)) };

    case "octri_init_sdk_repo":
      requirePublish(ctx);
      return api.initializeRepo(client, projectOf(ctx, args), stringArg(args, "language"), {
        staging: { owner: stringArg(args, "staging_owner"), repo: stringArg(args, "staging_repo"), branch: stringArg(args, "staging_branch") },
        production: { owner: stringArg(args, "production_owner"), repo: stringArg(args, "production_repo"), branch: stringArg(args, "production_branch") },
      });

    // ── MCP Studio ───────────────────────────────────────────────────────────

    case "octri_list_guide_workflows": {
      const body = await api.getMcpGuideWorkflows(client, projectOf(ctx, args));
      const only = args.guide;
      if (typeof only !== "string" || only === "") return body;
      const guides = body.guides.filter((g) => g.slug === only || g.id === only);
      if (guides.length === 0) throw new Error(`No guide is called "${only}".`);
      return { ...body, guides };
    }

    case "octri_get_claude_plugin":
      return api.getMcpClaudePlugin(client, projectOf(ctx, args));

    case "octri_download_claude_plugin": {
      const projectId = projectOf(ctx, args);
      return saveDownload(projectId, await api.downloadMcpClaudePlugin(client, projectId, args.practice === true ? "practice" : "main"), "claude-plugin.zip");
    }

    case "octri_download_mcp_package": {
      const projectId = projectOf(ctx, args);
      const target = enumArg(args, "target", ["bundle", "docker", "worker"] as const);
      const group = args.group;
      if (typeof group === "string" && group !== "" && target !== "bundle") throw new Error("`group` narrows a bundle: pass `target: \"bundle\"`.");
      if (target !== undefined) {
        return saveDownload(projectId, await api.downloadMcpDeployArtifact(client, projectId, target, typeof group === "string" && group !== "" ? group : undefined), `mcp-server-${target}`);
      }
      return saveDownload(projectId, await api.downloadMcpPackage(client, projectId, enumArg(args, "registry", ["npm", "pypi"] as const) ?? "npm"), "mcp-package.zip");
    }

    case "octri_export_mcp_audit": {
      const projectId = projectOf(ctx, args);
      const format = enumArg(args, "format", ["csv", "json"] as const) ?? "csv";
      const outcome = enumArg(args, "outcome", api.MCP_AUDIT_OUTCOMES);
      const source = enumArg(args, "source", api.MCP_AUDIT_SOURCES);
      const file = await api.exportMcpAudit(client, projectId, format, {
        ...optionalString(args, "tool"),
        ...optionalString(args, "who"),
        ...optionalString(args, "from"),
        ...optionalString(args, "to"),
        ...(outcome === undefined ? {} : { outcome }),
        ...(source === undefined ? {} : { source }),
      });
      return saveDownload(projectId, file, `mcp-audit.${format}`);
    }

    case "octri_run_mcp_test": {
      const projectId = projectOf(ctx, args);
      const repeat = args.repeat;
      if (repeat !== undefined && (typeof repeat !== "number" || !Number.isInteger(repeat) || repeat < 1 || repeat > 5)) {
        throw new Error("`repeat` is a whole number from 1 to 5.");
      }
      if (Array.isArray(args.tasks)) await api.saveMcpTestTasks(client, projectId, args.tasks);
      const draft = (objectArg(args, "draft") as api.McpDraftBody | undefined) ?? api.publishedMcpDraft(await api.getMcpPublishedListing(client, projectId));
      const models = stringList(args, "models");
      const taskIds = stringList(args, "task_ids");
      return api.startMcpTestRun(client, projectId, {
        draft,
        ...(models.length > 0 ? { models } : {}),
        ...(typeof repeat === "number" ? { repeat } : {}),
        ...(taskIds.length > 0 ? { taskIds } : {}),
      });
    }

    case "octri_get_mcp_test_run":
      return api.getMcpTestRun(client, projectOf(ctx, args), stringArg(args, "run_id"));

    case "octri_forget_mcp_connection": {
      requireDelete(ctx);
      const grantId = stringArg(args, "grant_id");
      await api.removeOwnMcpConnection(client, projectOf(ctx, args), grantId);
      return { id: grantId, removed: true };
    }

    // ── Credentials and this machine's session (--allow-credentials) ─────────

    case "octri_auth_login": {
      requireCredentials(ctx);
      const { apiUrl, profile } = ctx.settings;
      const first = await login(apiUrl, stringArg(args, "email"), secretFromEnv(args, "password_env"));
      const session = "mfaRequired" in first ? await completeMfa(apiUrl, first.challengeToken, stringArg(args, "code")) : first;
      updateProfile({ apiUrl, accessToken: session.accessToken, refreshToken: session.refreshToken, email: session.user.email, orgId: session.org.id }, profile);
      reloadSession(ctx);
      return { profile, apiUrl, user: session.user, org: session.org };
    }

    case "octri_auth_logout":
      requireCredentials(ctx);
      // Best effort on the server, as in `octri auth logout`: local tokens clear regardless.
      await client.request("/auth/logout", { method: "POST", body: {} }).catch(() => undefined);
      updateProfile({ accessToken: undefined, refreshToken: undefined, email: undefined, orgId: undefined }, ctx.settings.profile);
      reloadSession(ctx);
      return { ok: true };

    case "octri_auth_token":
      requireCredentials(ctx);
      if (ctx.settings.accessToken === undefined) throw new Error("No stored token. Sign in first.");
      return { token: ctx.settings.accessToken };

    case "octri_auth_profiles":
      requireCredentials(ctx);
      return profileSummary();

    case "octri_get_config":
      requireCredentials(ctx);
      return { path: configPath(), profile: ctx.settings.profile, values: redactedProfile(ctx.settings.profile) };

    case "octri_set_config": {
      requireCredentials(ctx);
      const key = stringArg(args, "key");
      const patch = profilePatch(key, stringArg(args, "value"));
      updateProfile(patch, ctx.settings.profile);
      reloadSession(ctx);
      // The value itself may be an API key.
      return { key, updated: true };
    }

    case "octri_use_profile": {
      requireCredentials(ctx);
      const name = stringArg(args, "profile");
      const url = args.api_url;
      const profile = useProfile(name, typeof url === "string" && url !== "" ? normalizeApiUrl(url) : undefined);
      reloadSession(ctx);
      return { profile: name, apiUrl: profile.apiUrl };
    }

    case "octri_select_project": {
      requireCredentials(ctx);
      const project = await api.getProject(client, projectOf(ctx, args));
      updateProfile({ defaultProject: project.id }, ctx.settings.profile);
      reloadSession(ctx);
      return { project: project.id, name: project.name };
    }

    case "octri_switch_org": {
      requireCredentials(ctx);
      const orgId = stringArg(args, "org_id");
      const tokens = await api.switchOrg(client, orgId);
      updateProfile(
        {
          ...(tokens.accessToken === undefined ? {} : { accessToken: tokens.accessToken }),
          ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
          defaultProject: undefined,
        },
        ctx.settings.profile,
      );
      reloadSession(ctx);
      return { orgId, switched: true };
    }

    case "octri_create_api_key": {
      requireCredentials(ctx);
      const expires = args.expires;
      const expiresAt = typeof expires === "string" && expires !== "" ? new Date(/T/.test(expires) ? expires : `${expires}T00:00:00.000Z`).toISOString() : undefined;
      return api.createApiKey(client, stringArg(args, "name"), expiresAt, args.project_only === true ? projectOf(ctx, args) : undefined);
    }

    case "octri_connect_github":
      requireCredentials(ctx);
      return api.githubConnect(client, projectOf(ctx, args), {
        owner: stringArg(args, "owner"),
        repo: stringArg(args, "repo"),
        branch: stringArg(args, "branch", "main"),
        specPath: stringArg(args, "path", "openapi.yaml"),
      });

    case "octri_reveal_monitoring_token":
      requireCredentials(ctx);
      return api.monitoringSdkConfig(client, projectOf(ctx, args));

    case "octri_set_member_role": {
      requireCredentials(ctx);
      const userId = stringArg(args, "user_id");
      const role = enumArg(args, "role", ["admin", "member", "viewer"] as const);
      if (role === undefined) throw new Error("`role` is required.");
      await api.updateMember(client, await orgOf(ctx, args), userId, { role });
      return { userId, role };
    }

    case "octri_create_invite":
      requireCredentials(ctx);
      return api.createInvite(client, await orgOf(ctx, args), stringArg(args, "email"), enumArg(args, "role", ["admin", "member", "viewer"] as const) ?? "member");

    case "octri_resend_invite": {
      requireCredentials(ctx);
      const inviteId = stringArg(args, "invite_id");
      await api.resendInvite(client, await orgOf(ctx, args), inviteId);
      return { resent: inviteId };
    }

    case "octri_create_mcp_installation":
      requireCredentials(ctx);
      return api.createMcpInstallation(client, projectOf(ctx, args), {
        name: stringArg(args, "name"),
        credential: credentialOf(args),
        access: accessOf(args) ?? { token: true, team: false, link: false },
        limits: limitsOf(args, { readOnly: false, dryRun: false, deniedTools: [] }),
      });

    case "octri_update_mcp_installation": {
      requireCredentials(ctx);
      const projectId = projectOf(ctx, args);
      const id = stringArg(args, "installation_id");
      const current = (await api.listMcpInstallations(client, projectId)).find((i) => i.id === id);
      if (current === undefined) throw new Error(`No installation ${id}.`);
      const access = accessOf(args);
      const changesLimits = args.read_only !== undefined || args.dry_run !== undefined || args.deny_tools !== undefined;
      const change = {
        ...optionalString(args, "name"),
        ...(access === undefined ? {} : { access }),
        ...(changesLimits ? { limits: limitsOf(args, current.limits) } : {}),
      };
      if (Object.keys(change).length === 0) throw new Error("Pass `name`, `access`, `read_only`, `dry_run` or `deny_tools`.");
      return api.updateMcpInstallation(client, projectId, id, change);
    }

    case "octri_replace_mcp_installation_credential":
      requireCredentials(ctx);
      return api.replaceMcpInstallationCredential(client, projectOf(ctx, args), stringArg(args, "installation_id"), credentialOf(args));

    case "octri_rotate_mcp_installation_token":
      requireCredentials(ctx);
      return api.rotateMcpInstallationToken(client, projectOf(ctx, args), stringArg(args, "installation_id"));

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ─── Local artifact cache (shared with `octri lab`) ───────────────────────────

// The ids below come from an agent, and an agent can be steered by text it has
// read (a spec description, a monitoring issue a user wrote). Joined into a path
// unchecked, `build_id: "../../.."` listed and read any file this user can,
// ~/.octri/config.json with the session and API key included.

/** Ids the API issues. Anything else is refused before it reaches a path. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** SDK language ids: `typescript`, `python`, `go`… */
const SAFE_LANGUAGE = /^[a-z][a-z0-9-]{0,31}$/;

function pathSegment(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new Error(`Invalid ${what}: ${JSON.stringify(value)}.`);
  return value;
}

/** Refuses any path that resolves outside the local artifact cache. */
function insideLabCache(path: string): string {
  const root = resolvePath(cacheDir(), "lab");
  const full = resolvePath(path);
  if (!full.startsWith(root + sep)) {
    throw new Error("That path is outside the local artifact cache.");
  }
  return full;
}

function runDir(projectId: string, buildId: string): string {
  return insideLabCache(
    join(
      cacheDir(),
      "lab",
      pathSegment(projectId, SAFE_ID, "project_id"),
      pathSegment(buildId, SAFE_ID, "build_id"),
    ),
  );
}

function languageDir(
  projectId: string,
  buildId: string,
  language: string,
): string {
  return insideLabCache(
    join(runDir(projectId, buildId), pathSegment(language, SAFE_LANGUAGE, "language")),
  );
}

async function fetchArtifacts(
  ctx: ToolContext,
  projectId: string,
  buildId: string,
  languages: readonly string[],
): Promise<unknown> {
  const artifacts = await api.listArtifacts(
    ctx.client,
    projectId,
    buildId,
    true,
  );
  const wanted =
    languages.length === 0
      ? artifacts
      : artifacts.filter((a) => languages.includes(a.language));

  const destination = runDir(projectId, buildId);
  mkdirSync(destination, { recursive: true });
  const results: unknown[] = [];

  for (const artifact of wanted) {
    if (artifact.url === undefined) {
      results.push({
        language: artifact.language,
        ok: false,
        reason: "no download URL (build may still be running)",
      });
      continue;
    }
    // The language comes from the API's response; it names a directory too.
    let target: string;
    try {
      target = languageDir(projectId, buildId, artifact.language);
    } catch (err) {
      results.push({ language: artifact.language, ok: false, reason: (err as Error).message });
      continue;
    }
    const response = await ctx.client.fetchRaw(artifact.url);
    const buffer = Buffer.from(await response.arrayBuffer());

    try {
      const files = extract(buffer, target, safeArtifactFilename(artifact.url));
      const hash = createHash("sha256");
      for (const file of [...files].sort((a, b) =>
        a.path.localeCompare(b.path),
      )) {
        hash.update(file.path).update("\0");
        hash.update(readFileSync(join(target, file.path)));
      }
      results.push({
        language: artifact.language,
        ok: true,
        files: files.length,
        bytes: files.reduce((sum, f) => sum + f.size, 0),
        fingerprint: hash.digest("hex").slice(0, 16),
        path: target,
      });
    } catch (err) {
      const archivePath = join(destination, `${artifact.language}.archive`);
      writeFileSync(archivePath, buffer);
      results.push({
        language: artifact.language,
        ok: false,
        reason: (err as Error).message,
        archive: archivePath,
      });
    }
  }

  return { buildId, root: destination, artifacts: results };
}

function diffBuilds(
  projectId: string,
  fromBuildId: string,
  toBuildId: string,
  language?: string,
): unknown {
  const languagesOf = (buildId: string): string[] => {
    const root = runDir(projectId, buildId);
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  };

  const languages = [
    ...new Set([...languagesOf(fromBuildId), ...languagesOf(toBuildId)]),
  ].filter((lang) => language === undefined || lang === language);

  if (languages.length === 0) {
    throw new Error(
      "Neither build is fetched locally. Call octri_fetch_artifacts on both first.",
    );
  }

  return {
    from: fromBuildId,
    to: toBuildId,
    languages: languages.map((lang) => {
      const a = hashMap(languageDir(projectId, fromBuildId, lang));
      const b = hashMap(languageDir(projectId, toBuildId, lang));
      const added = [...b.keys()].filter((p) => !a.has(p)).sort();
      const removed = [...a.keys()].filter((p) => !b.has(p)).sort();
      const changed = [...b.keys()]
        .filter((p) => a.has(p) && a.get(p) !== b.get(p))
        .sort();
      return {
        language: lang,
        identical: added.length + removed.length + changed.length === 0,
        added,
        removed,
        changed,
        unchanged: b.size - added.length - changed.length,
      };
    }),
  };
}

function hashMap(root: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!existsSync(root)) return map;
  for (const path of walk(root)) {
    map.set(
      relative(root, path).split(sep).join("/"),
      createHash("sha256").update(readFileSync(path)).digest("hex"),
    );
  }
  return map;
}

function walk(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/** The server with every tool registered, not yet bound to a transport. */
export function createServer(settings: Resolved, options: ServeOptions): Server {
  const ctx: ToolContext = {
    settings,
    client: new OctriClient(settings),
    options,
  };

  const server = new Server(
    { name: "octri-cli", version: CLI_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", () => ({
    tools: tools(options),
  }));

  server.setRequestHandler("tools/call", async (request) => {
    const args = (request.params.arguments ?? {}) as Args;
    try {
      assertSafeIds(args);
      const result = await dispatch(ctx, request.params.name, args);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    } catch (err) {
      // Errors come back as tool results, not protocol errors, so the agent can
      // read the message and correct itself instead of losing the turn.
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: `${(err as Error).name}: ${(err as Error).message}`,
          },
        ],
      };
    }
  });

  return server;
}

function settingsFor(options: ServeOptions): Resolved {
  return resolve({
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
    ...(options.project === undefined ? {} : { project: options.project }),
  });
}

export async function serve(options: ServeOptions): Promise<void> {
  const settings = settingsFor(options);

  // stdio only: stdout is the protocol channel, so nothing else may write there.
  // The first message picks the protocol: a 2025 initialize, or a 2026-07-28
  // request on its own. Either way one server serves the whole connection.
  serveStdio(() => createServer(settings, options));
  process.stderr.write(
    `octri mcp: serving ${tools(options).length} tools against ${settings.apiUrl}\n`,
  );
}
