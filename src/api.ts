/**
 * Typed façade over the Octri HTTP surface.
 *
 * Both the terminal commands and the MCP server call into this module, so a
 * route only ever gets spelled once and an agent driving the CLI over MCP sees
 * exactly the same behaviour a human does.
 *
 * Route split (see the repo's CLAUDE.md): client-facing project/spec/SDK-build
 * routes live under `routes/v1`, while Studio-shaped routes (settings, live
 * operations, preview, repos) are the dashboard's own. Both are mounted under
 * the same `/api/v1` prefix, so they share one client.
 */

import { ApiError, type OctriClient } from "./client.js";

// ─── Shared shapes ────────────────────────────────────────────────────────────

export interface Project {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  docsUrl?: string;
  specCount?: number;
}

export interface Spec {
  id: string;
  version: string;
  title?: string;
  status?: string;
  createdAt?: string;
  endpointCount?: number;
  isCurrent?: boolean;
}

export type LangBuildStatus =
  | "queued"
  | "generating"
  | "verifying"
  | "packaging"
  | "installing"
  | "verified"
  | "ready"
  | "failed";

export type BuildStatus =
  | "queued"
  | "generating"
  | "ready"
  | "partial"
  | "failed";

/**
 * Whether a built SDK is Ready, as the dashboard shows it. The server decides;
 * null before the language is built, absent on an API older than this field.
 */
export type SdkReadiness =
  | "ready"
  | "checks_running"
  | "checks_failed"
  | "source_ready";

/** What the staging repository's own checks said about an artifact. */
export interface RepositoryCheck {
  state: "pending" | "passed" | "failed";
  commitSha: string;
  /** Whether the staging repository still holds this artifact at this commit. */
  staged: boolean;
  total: number;
  passed: number;
  failed: number;
  blockingFailures: {
    stage: string;
    name: string;
    message: string;
    url: string | null;
  }[];
  /** The run on the repository's host. */
  url: string | null;
  checkedAt: string | null;
}

export interface BuildArtifactSummary {
  languageId: string;
  languageName: string;
  status: LangBuildStatus;
  errorMessage?: string;
  downloadUrl?: string;
  /** Permanent public download link: works signed out and counts downloads. */
  shareUrl?: string;
  publishStatus?: string;
  registry?: string;
  registryPackageName?: string;
  publishedVersion?: string;
  publishError?: string;
  generationVerification?: unknown;
  readiness?: SdkReadiness | null;
  repositoryCheck?: RepositoryCheck | null;
  /** The open pull request that brings this SDK to its staging repository. */
  pullRequestUrl?: string | null;
}

export interface Build {
  id: string;
  version: string;
  languages: string[];
  trigger: string;
  status: BuildStatus;
  createdAt: string;
  artifacts: BuildArtifactSummary[];
}

export interface Artifact {
  id: string;
  language: string;
  version: string;
  fileSizeBytes?: number;
  downloadCount?: number;
  /** Permanent public download link: works signed out and counts downloads. */
  shareUrl?: string;
  publishStatus?: string;
  registry?: string;
  registryPackageName?: string;
  publishedAt?: string;
  url?: string;
  generationVerification?: unknown;
  readiness?: SdkReadiness | null;
  repositoryCheck?: RepositoryCheck | null;
  /** The open pull request that brings this SDK to its staging repository. */
  pullRequestUrl?: string | null;
}

export interface SdkLanguage {
  id: string;
  name: string;
  preferences?: Record<string, unknown>;
}

export interface SdkOperation {
  slug?: string;
  operationId?: string;
  method: string;
  path: string;
  summary?: string;
  tags?: string[];
  deprecated?: boolean;
  [key: string]: unknown;
}

export interface SdkSettingsBundle {
  sdkSettings: Record<string, unknown>;
  sdkEndpoints: Record<string, unknown>;
  deprecationBaselines: { sdk: unknown; docs: unknown };
  revision: number;
  release?: {
    revision: number;
    version: string;
    publishedAt: string;
    changelog: string;
  };
  repoHookKeys: { slug: string; langId: string }[];
}

export interface ValidationResult {
  valid: boolean;
  summary?: Record<string, unknown>;
  errors?: { message: string; path?: string; severity?: string }[];
  warnings?: { message: string; path?: string }[];
}

export interface DocPage {
  slug: string;
  title: string;
  type?: string;
  updatedAt?: string;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export type McpToolPolicy = "auto" | "confirm" | "off";

// ─── Auth / identity ──────────────────────────────────────────────────────────

export interface Membership {
  orgId: string;
  orgName: string;
  role: string;
  status: string;
}

export interface Me {
  user: { id: string; email: string; name?: string };
  org: { id: string; name: string; plan: string; billingStatus?: string };
  role?: string;
  memberships?: Membership[];
}

export function me(client: OctriClient): Promise<Me> {
  return client.request<Me>("/auth/me");
}

// ─── Projects ─────────────────────────────────────────────────────────────────

export async function listProjects(client: OctriClient): Promise<Project[]> {
  const body = await client.request<{ projects?: Project[] } | Project[]>(
    "/projects",
  );
  return Array.isArray(body) ? body : (body.projects ?? []);
}

export async function getProject(
  client: OctriClient,
  projectId: string,
): Promise<Project> {
  const body = await client.request<{ project?: Project } & Project>(
    `/projects/${projectId}`,
  );
  return body.project ?? body;
}

export async function createProject(
  client: OctriClient,
  input: { name: string; description?: string },
): Promise<Project> {
  const body = await client.request<{ project?: Project } & Project>(
    "/projects",
    { method: "POST", body: input },
  );
  return body.project ?? body;
}

export function updateProject(
  client: OctriClient,
  projectId: string,
  patch: Record<string, unknown>,
): Promise<unknown> {
  return client.request(`/projects/${projectId}`, {
    method: "PATCH",
    body: patch,
  });
}

// ─── Specs ────────────────────────────────────────────────────────────────────

export async function listSpecs(
  client: OctriClient,
  projectId: string,
): Promise<Spec[]> {
  const body = await client.request<{ specs?: Spec[] } | Spec[]>(
    `/projects/${projectId}/specs`,
  );
  return Array.isArray(body) ? body : (body.specs ?? []);
}

/**
 * Uploads spec text. Goes through `/specs/raw` rather than the multipart
 * `/specs/upload` route, same ingestion pipeline, no multipart encoding to
 * hand-roll, and it works identically for JSON and YAML.
 */
export interface SpecIngestResult {
  specId: string;
  version: string;
  endpointCount: number;
  jobs?: unknown;
}

export function uploadSpecContent(
  client: OctriClient,
  projectId: string,
  content: string,
): Promise<SpecIngestResult> {
  return client.request(`/projects/${projectId}/specs/raw`, {
    method: "POST",
    body: { content },
    // Large enterprise specs take a while to parse server-side.
    timeoutMs: 120_000,
  });
}

export function importSpecUrl(
  client: OctriClient,
  projectId: string,
  url: string,
): Promise<SpecIngestResult> {
  return client.request(`/projects/${projectId}/specs/url`, {
    method: "POST",
    body: { url },
    timeoutMs: 120_000,
  });
}

/**
 * Ingestion progress. Note the nesting: the spec's own row status and the
 * generation pipeline's roll-up are separate: a spec can be `complete` while
 * its doc pages are still being written.
 */
export interface SpecStatus {
  spec: {
    id: string;
    version: string;
    status: string;
    endpointCount?: number;
    isCurrent?: boolean;
  };
  project: { id: string; status: string; docsUrl?: string };
  generation: {
    overallStatus: "queued" | "generating" | "complete" | "partial" | "failed";
    percentComplete: number;
    jobs: {
      type: string;
      status: string;
      progress: { total: number; completed: number; failed: number };
    }[];
    allComplete: boolean;
    anyFailed: boolean;
  };
}

export function specStatus(
  client: OctriClient,
  projectId: string,
  specId: string,
): Promise<SpecStatus> {
  return client.request(`/projects/${projectId}/specs/${specId}/status`);
}

export function deleteSpec(
  client: OctriClient,
  projectId: string,
  specId: string,
): Promise<unknown> {
  return client.request(`/projects/${projectId}/specs/${specId}`, {
    method: "DELETE",
  });
}

// ─── SDK: catalogue, config, preview ──────────────────────────────────────────

export async function listLanguages(
  client: OctriClient,
): Promise<SdkLanguage[]> {
  const body = await client.request<
    { languages?: SdkLanguage[] | Record<string, SdkLanguage> } | SdkLanguage[]
  >("/sdk/languages");

  const raw = Array.isArray(body) ? body : body.languages;
  if (raw === undefined) return [];
  // The generator returns an object keyed by language id; the dashboard
  // normalises it to an array. Accept both so a stubbed generator works too.
  return Array.isArray(raw)
    ? raw
    : Object.entries(raw).map(([id, value]) => ({ ...value, id }));
}

export async function listOperations(
  client: OctriClient,
  projectId: string,
): Promise<SdkOperation[]> {
  const body = await client.request<{ operations: SdkOperation[] }>(
    `/projects/${projectId}/sdk/operations`,
  );
  return body.operations ?? [];
}

export function getSdkSettings(
  client: OctriClient,
  projectId: string,
): Promise<SdkSettingsBundle> {
  return client.request(`/projects/${projectId}/sdk-settings`);
}

/**
 * Publishes the Studio draft. `revision` is an optimistic-concurrency guard.
 * Pass the value from a fresh `getSdkSettings`, or the API rejects the write.
 */
export function putSdkSettings(
  client: OctriClient,
  projectId: string,
  body: {
    settings: Record<string, unknown>;
    endpoints?: Record<string, unknown>;
    revision: number;
    version?: string;
    changelog?: string;
  },
): Promise<unknown> {
  return client.request(`/projects/${projectId}/sdk-settings`, {
    method: "PUT",
    body: { endpoints: {}, changelog: "", ...body },
  });
}

export function getSdkCustomisation(
  client: OctriClient,
  projectId: string,
): Promise<{ sdkCustomisation: Record<string, unknown> }> {
  return client.request(`/projects/${projectId}/sdk-customisation`);
}

export function patchSdkCustomisation(
  client: OctriClient,
  projectId: string,
  patch: Record<string, unknown>,
): Promise<unknown> {
  return client.request(`/projects/${projectId}/sdk-customisation`, {
    method: "PATCH",
    body: patch,
  });
}

export function validateSpec(
  client: OctriClient,
  projectId: string,
): Promise<ValidationResult> {
  return client.request(`/projects/${projectId}/sdk/validate`, {
    method: "POST",
    body: {},
    timeoutMs: 120_000,
  });
}

export type AuditSeverity = "error" | "warning" | "info" | string;

export interface AuditFinding {
  key: string;
  ruleId: string;
  title: string;
  why?: string;
  severity: AuditSeverity;
  target: string;
  message: string;
  fixable: boolean;
  fix?: { label: string; kind: string; field: string };
}

export interface AuditRule {
  ruleId: string;
  title: string;
  weight: number;
  findings: number;
  deduction: number;
}

export interface AuditResult {
  score: number;
  maxScore: number;
  findings: AuditFinding[];
  ignoredFindings: AuditFinding[];
  appliedFindings: AuditFinding[];
  byRule: AuditRule[];
  surface: { operations: number; models: number };
}

/** Spec-quality report. A read: the generator scores the stored spec in place. */
export function auditSdk(
  client: OctriClient,
  projectId: string,
): Promise<AuditResult> {
  return client.request(`/projects/${projectId}/sdk/audit`, {
    timeoutMs: 120_000,
  });
}

/** Applies one fixable finding to the spec, returning the re-scored audit. */
export function applyAuditFinding(
  client: OctriClient,
  projectId: string,
  key: string,
  input?: unknown,
): Promise<AuditResult & { appliedKey: string }> {
  return client.request(`/projects/${projectId}/sdk/audit/apply`, {
    method: "POST",
    body: input === undefined ? { key } : { key, input },
    timeoutMs: 120_000,
  });
}

/** Mutes (or un-mutes) one finding, returning the re-scored audit. */
export function ignoreAuditFinding(
  client: OctriClient,
  projectId: string,
  key: string,
  ignored: boolean,
): Promise<AuditResult> {
  return client.request(`/projects/${projectId}/sdk/audit/ignore`, {
    method: "POST",
    body: { key, ignored },
    timeoutMs: 120_000,
  });
}

export interface PreviewFile {
  path: string;
  content: string;
}

/**
 * Single-language generator preview. This is the fast loop for generator work:
 * it returns real emitted files without spending a build.
 */
export async function previewSdk(
  client: OctriClient,
  projectId: string,
  language: string,
  preferences: Record<string, unknown> = {},
): Promise<PreviewFile[]> {
  const body = await client.request<{ files?: PreviewFile[] }>(
    `/projects/${projectId}/sdk/preview`,
    {
      method: "POST",
      body: { language, preferences },
      timeoutMs: 180_000,
    },
  );
  return body.files ?? [];
}

// ─── SDK: builds ──────────────────────────────────────────────────────────────

export interface TriggerResult {
  buildId: string;
  message: string;
}

export function triggerBuild(
  client: OctriClient,
  projectId: string,
  input: {
    languages: string[];
    version?: string;
    preferences?: Record<string, unknown>;
    languagePreferences?: Record<string, Record<string, unknown>>;
    releaseRevision?: number;
  },
): Promise<TriggerResult> {
  return client.request(`/projects/${projectId}/sdk/trigger`, {
    method: "POST",
    body: input,
  });
}

export interface BuildsPage {
  builds: Build[];
  total: number;
  page: number;
  pageSize: number;
}

/** How a page of builds went: the count by status, and failures by language. */
export function buildHealth(builds: readonly Build[]): {
  byStatus: Record<string, number>;
  failuresByLanguage: Record<string, number>;
} {
  const byStatus: Record<string, number> = {};
  const failuresByLanguage: Record<string, number> = {};
  for (const build of builds) {
    byStatus[build.status] = (byStatus[build.status] ?? 0) + 1;
    for (const artifact of build.artifacts) {
      if (artifact.status === "failed") {
        failuresByLanguage[artifact.languageId] = (failuresByLanguage[artifact.languageId] ?? 0) + 1;
      }
    }
  }
  return { byStatus, failuresByLanguage };
}

export function listBuilds(
  client: OctriClient,
  projectId: string,
  page = 1,
): Promise<BuildsPage> {
  return client.request(`/projects/${projectId}/sdk/builds`, {
    query: { page },
  });
}

/** Single build, read off the paginated list (there is no by-id build route). */
export async function findBuild(
  client: OctriClient,
  projectId: string,
  buildId: string,
): Promise<Build | undefined> {
  for (let page = 1; page <= 5; page += 1) {
    const result = await listBuilds(client, projectId, page);
    const hit = result.builds.find((b) => b.id === buildId);
    if (hit !== undefined) return hit;
    if (result.builds.length === 0 || page * result.pageSize >= result.total) {
      return undefined;
    }
  }
  return undefined;
}

export async function listArtifacts(
  client: OctriClient,
  projectId: string,
  buildId: string,
  directDownload = false,
): Promise<Artifact[]> {
  const body = await client.request<{ artifacts: Artifact[] }>(
    `/projects/${projectId}/sdk/builds/${buildId}/artifacts`,
    directDownload ? { query: { delivery: "direct" } } : {},
  );
  return body.artifacts ?? [];
}

export function retryBuild(
  client: OctriClient,
  projectId: string,
  buildId: string,
  languages: string[],
): Promise<unknown> {
  return client.request(`/projects/${projectId}/sdk/builds/${buildId}/retry`, {
    method: "POST",
    body: { languages },
  });
}

export function publishBuild(
  client: OctriClient,
  projectId: string,
  buildId: string,
  input: {
    languages?: string[];
    mode?: "pack" | "release";
    skipValidate?: boolean;
  },
): Promise<unknown> {
  return client.request(
    `/projects/${projectId}/sdk/builds/${buildId}/publish`,
    { method: "POST", body: input },
  );
}

// ─── SDK: per-language repos ──────────────────────────────────────────────────

export interface SdkRepoQuality {
  state: string;
}

export interface SdkRepoTarget {
  owner: string;
  repo: string;
  branch: string;
  commitSha?: string | null;
  stagedAt?: string | null;
  quality?: SdkRepoQuality;
}

export interface SdkRepo {
  langId: string;
  staging: SdkRepoTarget;
  production?: SdkRepoTarget | null;
  initializedAt?: string;
  lastVersion?: string | null;
}

export interface InitializeRepoInput {
  staging: Pick<SdkRepoTarget, "owner" | "repo" | "branch">;
  production: Pick<SdkRepoTarget, "owner" | "repo" | "branch">;
}

export async function listRepos(
  client: OctriClient,
  projectId: string,
): Promise<SdkRepo[]> {
  const body = await client.request<{ repos?: SdkRepo[] } | SdkRepo[]>(
    `/projects/${projectId}/sdk/repos`,
  );
  return Array.isArray(body) ? body : (body.repos ?? []);
}

export function initializeRepo(
  client: OctriClient,
  projectId: string,
  langId: string,
  body: InitializeRepoInput,
): Promise<unknown> {
  return client.request(
    `/projects/${projectId}/sdk/repos/${langId}/initialize`,
    { method: "POST", body, timeoutMs: 180_000 },
  );
}

export function promoteRepo(
  client: OctriClient,
  projectId: string,
  langId: string,
  body: Record<string, unknown> = {},
): Promise<unknown> {
  return client.request(`/projects/${projectId}/sdk/repos/${langId}/promote`, {
    method: "POST",
    body,
    timeoutMs: 180_000,
  });
}

// ─── Docs / changelog / MCP ───────────────────────────────────────────────────

export async function listDocPages(
  client: OctriClient,
  projectId: string,
): Promise<DocPage[]> {
  const body = await client.request<{ pages?: DocPage[] } | DocPage[]>(
    `/projects/${projectId}/docs/pages`,
  );
  return Array.isArray(body) ? body : (body.pages ?? []);
}

export function getDocPage(
  client: OctriClient,
  projectId: string,
  slug: string,
): Promise<Record<string, unknown>> {
  // One path segment (`:slug`): encoded so a `?` or `/` in it cannot shorten or re-route the path.
  return client.request(`/projects/${projectId}/docs/pages/${encodeURIComponent(slug)}`);
}

export function listChangelog(
  client: OctriClient,
  projectId: string,
  limit = 20,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/changelog`, {
    query: { limit },
  });
}

/** Public MCP tool catalogue derived from the project's SDK config. */
export async function listMcpTools(
  client: OctriClient,
  projectId: string,
): Promise<McpTool[]> {
  const body = await client.request<{ tools?: McpTool[] } | McpTool[]>(
    `/public/mcp/${projectId}/tools`,
  );
  return Array.isArray(body) ? body : (body.tools ?? []);
}

// ─── Polling helper ───────────────────────────────────────────────────────────

/** Language states that still have no terminal verdict. */
export const IN_FLIGHT: ReadonlySet<LangBuildStatus> = new Set([
  "queued",
  "generating",
  "verifying",
  "packaging",
  "installing",
  "verified",
]);

export function isTerminal(build: Build): boolean {
  if (build.status === "queued" || build.status === "generating") return false;
  return build.artifacts.every((a) => !IN_FLIGHT.has(a.status));
}

export interface WatchOptions {
  intervalMs?: number;
  timeoutMs?: number;
  onTick?: (build: Build) => void;
}

/**
 * Polls a build to completion.
 *
 * Polling rather than the `/ws/sdk` socket on purpose: that socket authenticates
 * from an `Authorization` header or cookie, neither of which Node's built-in
 * WebSocket can set, and adding a WebSocket dependency to buy ~1s of latency on
 * a multi-minute build is a bad trade.
 */
export async function watchBuild(
  client: OctriClient,
  projectId: string,
  buildId: string,
  { intervalMs = 2_000, timeoutMs = 45 * 60_000, onTick }: WatchOptions = {},
): Promise<Build> {
  const deadline = Date.now() + timeoutMs;
  let last: Build | undefined;

  while (Date.now() < deadline) {
    const build = await findBuild(client, projectId, buildId);
    if (build !== undefined) {
      last = build;
      onTick?.(build);
      if (isTerminal(build)) return build;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  if (last !== undefined) return last;
  throw new Error(`Build ${buildId} not found on this project.`);
}

/** Languages of a build whose staging repository is still running its checks. */
export function runningChecks(build: Build): string[] {
  return build.artifacts
    .filter((a) => a.readiness === "checks_running")
    .map((a) => a.languageId);
}

/** Whether an SDK is in an open pull request, so its checks have not started. */
export function awaitingMerge(
  artifact: Pick<BuildArtifactSummary, "readiness" | "pullRequestUrl">,
): boolean {
  return (
    artifact.readiness === "source_ready" && typeof artifact.pullRequestUrl === "string"
  );
}

/** The API notices a merge within about three minutes of being asked. */
const MERGE_NOTICE_MS = 5 * 60_000;

/**
 * Waits for the staging repositories' checks of a finished build and returns
 * its last state. An SDK in a pull request gets a few minutes for a merge to be
 * noticed; one with no staging repository is not waited on.
 */
export async function waitForChecks(
  client: OctriClient,
  projectId: string,
  build: Build,
  { intervalMs = 15_000, timeoutMs = 30 * 60_000, onTick }: WatchOptions = {},
): Promise<Build> {
  const startedAt = Date.now();
  let latest = build;
  for (;;) {
    const elapsed = Date.now() - startedAt;
    const waiting =
      runningChecks(latest).length > 0 ||
      (elapsed < MERGE_NOTICE_MS && latest.artifacts.some(awaitingMerge));
    if (!waiting || elapsed >= timeoutMs) return latest;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(intervalMs, timeoutMs - elapsed)),
    );
    latest = (await findBuild(client, projectId, build.id)) ?? latest;
    onTick?.(latest);
  }
}

// ─── Monitoring ───────────────────────────────────────────────────────────────
//
// Every read and write here goes through the dashboard's monitoring proxy, which
// scopes the call to the project's `environment` and keeps the platform's
// internal token server-side. The CLI therefore never holds a monitoring
// credential for these, only the artifact uploads use the project ingest token,
// and those talk to the monitoring service directly (see `./monitoring/upload.js`).

export interface MonitoringConnection {
  configured: boolean;
  enabled: boolean;
  statusPageEnabled?: boolean;
  docsBannerEnabled?: boolean;
  statusDomain?: string;
  environment?: string;
  ingestUrl?: string;
}

/** Credentials a CI job needs to upload symbolication artifacts. */
export interface MonitoringSdkConfig {
  baseUrl: string;
  ingestUrl: string;
  token?: string;
  environment: string;
}

export interface MonitoringWindow {
  since: string;
  until: string;
}

export interface MonitoringSummary {
  window: MonitoringWindow;
  total: number;
  errors: number;
  errorRate: number;
  distinctIssues: number;
  byLevel: Record<string, number>;
}

/** A de-minified stack frame; `resolved` marks one matched to an uploaded map. */
export interface MonitoringStackFrame {
  function?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  inApp?: boolean;
  resolved?: boolean;
  contextLine?: string;
}

export interface MonitoringErrorInfo {
  name?: string | null;
  message?: string | null;
  stack?: string;
  frames?: MonitoringStackFrame[];
}

export interface MonitoringIssue {
  _id: string;
  fingerprint: string;
  title?: string;
  culprit?: string | null;
  level?: string;
  method?: string | null;
  path?: string | null;
  status: "unresolved" | "resolved" | "ignored";
  count: number;
  usersAffected: number;
  firstSeen: string;
  lastSeen: string;
  lastMessage?: string | null;
  lastStatusCode?: number | null;
  lastError?: MonitoringErrorInfo | null;
  assignee?: { id?: string; name?: string; email?: string } | null;
}

export interface MonitoringLogEvent {
  _id: string;
  timestamp: string;
  level: string;
  method?: string | null;
  path?: string | null;
  message?: string | null;
  error?: MonitoringErrorInfo | null;
  statusCode?: number | null;
  latencyMs?: number | null;
  release?: string | null;
  requestId?: string | null;
}

export interface MonitoringTraceListItem {
  traceId: string;
  rootName?: string | null;
  rootService?: string | null;
  start: string;
  durationMs?: number | null;
  spanCount: number;
  hasError: boolean;
}

export interface MonitoringRelease {
  release: string;
  events: number;
  errors: number;
  errorRate: number;
  issues: number;
  usersAffected: number;
  firstSeen: string;
  lastSeen: string;
  newIssues: number;
  regressions: number;
}

export interface MonitoringAlertRule {
  _id: string;
  name: string;
  enabled: boolean;
  kind: "threshold" | "new_issue" | "regression";
  query?: string;
  threshold: number;
  windowMinutes: number;
  cooldownMinutes: number;
  channel:
    | { type: "webhook" | "slack" | "discord" | "teams"; url: string }
    | { type: "pagerduty"; routingKey: string }
    | { type: "opsgenie"; apiKey: string; region?: "us" | "eu" };
  lastTriggeredAt?: string | null;
  triggerCount: number;
}

export interface MonitoringCheck {
  _id: string;
  name: string;
  method: string;
  url: string;
  intervalMinutes: number;
  timeoutMs: number;
  enabled: boolean;
  source: "spec" | "manual";
  lastStatus?: string | null;
  lastRunAt?: string | null;
  uptime?: number | null;
}

export interface MonitoringTransactionStat {
  transaction: string;
  count: number;
  errorRate: number;
  p50: number;
  p95: number;
  avgMs: number;
  /** The transaction's SLO evaluated against the window, when it has one. */
  slo?: {
    maxP95Ms: number | null;
    maxErrorRate: number | null;
    latencyBreach: boolean;
    errorBreach: boolean;
    /** Errors over allowed errors: past 1 the budget is spent. */
    budgetBurn: number | null;
  };
}

export interface MonitoringArtifactRow {
  filename?: string;
  path?: string;
  release?: string;
  size?: number;
  uploadedAt?: string;
  createdAt?: string;
}

/** Range shorthand accepted by every windowed monitoring read. */
export type MonitoringRange = "1h" | "6h" | "24h" | "7d" | "30d" | "90d";

function monitoringPath(projectId: string, suffix: string): string {
  return `/projects/${projectId}/monitoring${suffix}`;
}

export function monitoringConnection(
  client: OctriClient,
  projectId: string,
): Promise<MonitoringConnection> {
  return client.request(monitoringPath(projectId, "/connection"));
}

export function setMonitoringEnabled(
  client: OctriClient,
  projectId: string,
  enabled: boolean,
): Promise<MonitoringConnection> {
  return client.request(
    monitoringPath(projectId, enabled ? "/enable" : "/disable"),
    { method: "POST" },
  );
}

export function monitoringSdkConfig(
  client: OctriClient,
  projectId: string,
): Promise<MonitoringSdkConfig> {
  return client.request(monitoringPath(projectId, "/sdk-config"));
}

export function monitoringSummary(
  client: OctriClient,
  projectId: string,
  range: string,
): Promise<MonitoringSummary> {
  return client.request(monitoringPath(projectId, "/summary"), {
    query: { range },
  });
}

export async function monitoringIssues(
  client: OctriClient,
  projectId: string,
  query: Record<string, string | number | undefined>,
): Promise<{ items: MonitoringIssue[]; count: number }> {
  const body = await client.request<{
    items?: MonitoringIssue[];
    count?: number;
  }>(monitoringPath(projectId, "/issues"), { query });
  return { items: body.items ?? [], count: body.count ?? 0 };
}

export function monitoringIssue(
  client: OctriClient,
  projectId: string,
  issueId: string,
): Promise<{ issue: MonitoringIssue; events: MonitoringLogEvent[] }> {
  return client.request(monitoringPath(projectId, `/issues/${issueId}`));
}

export function setIssueStatus(
  client: OctriClient,
  projectId: string,
  issueId: string,
  status: "unresolved" | "resolved" | "ignored",
): Promise<MonitoringIssue> {
  return client.request(monitoringPath(projectId, `/issues/${issueId}`), {
    method: "PATCH",
    body: { status },
  });
}

export function commentOnIssue(
  client: OctriClient,
  projectId: string,
  issueId: string,
  body: string,
): Promise<unknown> {
  return client.request(
    monitoringPath(projectId, `/issues/${issueId}/comments`),
    { method: "POST", body: { body } },
  );
}

export async function monitoringLogs(
  client: OctriClient,
  projectId: string,
  body: Record<string, unknown>,
): Promise<{ items: MonitoringLogEvent[]; count: number }> {
  const result = await client.request<{
    items?: MonitoringLogEvent[];
    count?: number;
  }>(monitoringPath(projectId, "/logs/query"), { method: "POST", body });
  return { items: result.items ?? [], count: result.count ?? 0 };
}

export async function monitoringTraces(
  client: OctriClient,
  projectId: string,
  query: Record<string, string | number | undefined>,
): Promise<{ items: MonitoringTraceListItem[]; count: number }> {
  const body = await client.request<{
    items?: MonitoringTraceListItem[];
    count?: number;
  }>(monitoringPath(projectId, "/traces"), { query });
  return { items: body.items ?? [], count: body.count ?? 0 };
}

export function monitoringTrace(
  client: OctriClient,
  projectId: string,
  traceId: string,
): Promise<Record<string, unknown>> {
  return client.request(monitoringPath(projectId, `/traces/${traceId}`));
}

/** The monitor returns the busiest transactions only: 50 unless asked, never more than this. */
export const PERFORMANCE_MAX_TRANSACTIONS = 200;

export function monitoringPerformance(
  client: OctriClient,
  projectId: string,
  range: string,
  limit?: number,
): Promise<{
  transactions: MonitoringTransactionStat[];
  nPlusOne: { query: string; service: string; tracesAffected: number }[];
}> {
  return client.request(monitoringPath(projectId, "/performance"), {
    query: { range, limit },
  });
}

export async function monitoringReleases(
  client: OctriClient,
  projectId: string,
  range: string,
): Promise<MonitoringRelease[]> {
  const body = await client.request<{ items?: MonitoringRelease[] }>(
    monitoringPath(projectId, "/releases"),
    { query: { range } },
  );
  return body.items ?? [];
}

export async function monitoringAlerts(
  client: OctriClient,
  projectId: string,
): Promise<MonitoringAlertRule[]> {
  const body = await client.request<{ items?: MonitoringAlertRule[] }>(
    monitoringPath(projectId, "/alerts"),
  );
  return body.items ?? [];
}

export function createMonitoringAlert(
  client: OctriClient,
  projectId: string,
  body: Record<string, unknown>,
): Promise<MonitoringAlertRule> {
  return client.request(monitoringPath(projectId, "/alerts"), {
    method: "POST",
    body,
  });
}

export function deleteMonitoringAlert(
  client: OctriClient,
  projectId: string,
  alertId: string,
): Promise<unknown> {
  return client.request(monitoringPath(projectId, `/alerts/${alertId}`), {
    method: "DELETE",
  });
}

export function evaluateMonitoringAlerts(
  client: OctriClient,
  projectId: string,
): Promise<{ evaluated: number; results: { rule: string; triggered?: boolean }[] }> {
  return client.request(monitoringPath(projectId, "/alerts/evaluate"), {
    method: "POST",
  });
}

export async function monitoringChecks(
  client: OctriClient,
  projectId: string,
): Promise<MonitoringCheck[]> {
  const body = await client.request<{ items?: MonitoringCheck[] }>(
    monitoringPath(projectId, "/checks"),
  );
  return body.items ?? [];
}

export function runMonitoringCheck(
  client: OctriClient,
  projectId: string,
  checkId: string,
): Promise<Record<string, unknown>> {
  return client.request(monitoringPath(projectId, `/checks/${checkId}/run`), {
    method: "POST",
    timeoutMs: 60_000,
  });
}

/**
 * Derives one check per endpoint from the current spec. `baseUrl` is only needed
 * when the spec declares no absolute server URL. Otherwise the first server wins.
 */
export function generateMonitoringChecks(
  client: OctriClient,
  projectId: string,
  options: { baseUrl?: string; intervalMinutes?: number } = {},
): Promise<{
  generated?: number;
  created?: number;
  updated?: number;
  skipped?: number;
  baseUrl?: string;
}> {
  return client.request(monitoringPath(projectId, "/checks/generate"), {
    method: "POST",
    body: {
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.intervalMinutes === undefined
        ? {}
        : { intervalMinutes: options.intervalMinutes }),
    },
    timeoutMs: 120_000,
  });
}

export function sendMonitoringTestEvent(
  client: OctriClient,
  projectId: string,
): Promise<Record<string, unknown>> {
  return client.request(monitoringPath(projectId, "/test-event"), {
    method: "POST",
    timeoutMs: 60_000,
  });
}

export async function monitoringArtifacts(
  client: OctriClient,
  projectId: string,
  kind: "sourcemaps" | "source-files",
  release?: string,
): Promise<MonitoringArtifactRow[]> {
  const body = await client.request<
    { items?: MonitoringArtifactRow[] } | MonitoringArtifactRow[]
  >(monitoringPath(projectId, `/${kind}`), {
    query: release === undefined ? {} : { release },
  });
  return Array.isArray(body) ? body : (body.items ?? []);
}

// ─── Organisation, members, invites ───────────────────────────────────────────

export interface Org {
  id: string;
  name: string;
  slug?: string;
  plan: string;
  /** Only set when the org came from the membership list. */
  role?: string;
  status?: string;
  planLimits?: Record<string, unknown>;
  usage?: Record<string, number>;
  preferredSdkLanguages?: string[];
  createdAt?: string;
}

export interface Member {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: string;
  status: string;
  mfaEnabled?: boolean;
  lastActiveAt?: string;
  joinedAt?: string;
}

export interface Invite {
  id: string;
  email: string;
  role: string;
  status: string;
  createdAt?: string;
  expiresAt?: string;
}

export interface BillingStatus {
  plan: string;
  status?: string;
  trialEndsAt?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
  usage?: Record<string, unknown>;
  limits?: Record<string, unknown>;
}

export interface Invoice {
  id?: string;
  number?: string;
  amount?: number;
  currency?: string;
  status?: string;
  createdAt?: string;
  hostedUrl?: string;
}

/**
 * Orgs the signed-in user belongs to.
 *
 * There is no `GET /orgs` collection route. Org membership is part of the
 * session, so the switcher (and this) reads it off `/auth/me`. The plan is only
 * known for the *active* org, which is why it is blank for the others.
 */
export async function listOrgs(client: OctriClient): Promise<Org[]> {
  const who = await me(client);
  const memberships = who.memberships ?? [];
  if (memberships.length === 0) {
    return [{ id: who.org.id, name: who.org.name, plan: who.org.plan }];
  }
  return memberships.map((m) => ({
    id: m.orgId,
    name: m.orgName,
    plan: m.orgId === who.org.id ? who.org.plan : "",
    role: m.role,
    status: m.status,
  }));
}

export async function getOrg(client: OctriClient, orgId: string): Promise<Org> {
  const body = await client.request<{ org: Org }>(`/orgs/${orgId}`);
  return body.org;
}

export async function listMembers(
  client: OctriClient,
  orgId: string,
): Promise<Member[]> {
  const body = await client.request<{ members?: Member[] }>(
    `/orgs/${orgId}/members`,
  );
  return body.members ?? [];
}

export function updateMember(
  client: OctriClient,
  orgId: string,
  userId: string,
  patch: { role?: string; status?: string },
): Promise<unknown> {
  return client.request(`/orgs/${orgId}/members/${userId}`, {
    method: "PATCH",
    body: patch,
  });
}

export function removeMember(
  client: OctriClient,
  orgId: string,
  userId: string,
): Promise<unknown> {
  return client.request(`/orgs/${orgId}/members/${userId}`, {
    method: "DELETE",
  });
}

export async function listInvites(
  client: OctriClient,
  orgId: string,
): Promise<Invite[]> {
  const body = await client.request<{ invites?: Invite[] }>(
    `/orgs/${orgId}/invites`,
  );
  return body.invites ?? [];
}

export function createInvite(
  client: OctriClient,
  orgId: string,
  email: string,
  role: string,
): Promise<unknown> {
  return client.request(`/orgs/${orgId}/invites`, {
    method: "POST",
    body: { email, role },
  });
}

export function resendInvite(
  client: OctriClient,
  orgId: string,
  inviteId: string,
): Promise<unknown> {
  return client.request(`/orgs/${orgId}/invites/${inviteId}/resend`, {
    method: "POST",
  });
}

export function revokeInvite(
  client: OctriClient,
  orgId: string,
  inviteId: string,
): Promise<unknown> {
  return client.request(`/orgs/${orgId}/invites/${inviteId}`, {
    method: "DELETE",
  });
}

export function orgUsage(
  client: OctriClient,
  orgId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/orgs/${orgId}/usage`);
}

export function billingStatus(
  client: OctriClient,
  orgId: string,
): Promise<BillingStatus> {
  return client.request(`/orgs/${orgId}/billing/status`);
}

export async function listInvoices(
  client: OctriClient,
  orgId: string,
): Promise<Invoice[]> {
  const body = await client.request<{ invoices?: Invoice[] }>(
    `/orgs/${orgId}/billing/invoices`,
  );
  return body.invoices ?? [];
}

/** Re-issues the session against another org. Returns the new tokens. */
export function switchOrg(
  client: OctriClient,
  orgId: string,
): Promise<{ accessToken?: string; refreshToken?: string }> {
  return client.request("/auth/switch-org", {
    method: "POST",
    body: { orgId },
  });
}

// ─── API keys ─────────────────────────────────────────────────────────────────

export interface ApiKey {
  id: string;
  name: string;
  prefix?: string;
  lastUsedAt?: string;
  expiresAt?: string;
  createdAt?: string;
  createdBy?: string;
  /** The one project a project-scoped key works for; absent for an org-wide key. */
  project?: { id: string; name: string };
}

export async function listApiKeys(client: OctriClient): Promise<ApiKey[]> {
  const body = await client.request<{ keys?: ApiKey[] } | ApiKey[]>(
    "/api-keys",
  );
  return Array.isArray(body) ? body : (body.keys ?? []);
}

/**
 * `plaintext` is returned once, on creation, and is never readable again. With
 * `projectId` the key works for that one project only, with its creator's own
 * permissions there.
 */
export function createApiKey(
  client: OctriClient,
  name: string,
  expiresAt?: string,
  projectId?: string,
): Promise<{ key: ApiKey; plaintext: string }> {
  return client.request("/api-keys", {
    method: "POST",
    body: {
      name,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    },
  });
}

export function revokeApiKey(
  client: OctriClient,
  keyId: string,
): Promise<unknown> {
  return client.request(`/api-keys/${keyId}`, { method: "DELETE" });
}

// ─── Docs authoring: pages, guides, nav, versions, domain ─────────────────────

export interface DocPageDetail extends DocPage {
  hasDraft?: boolean;
  noindex?: boolean;
  publishedAt?: string;
}

export interface GenerationSummary {
  total?: number;
  generated?: number;
  stale?: number;
  missing?: number;
  edited?: number;
  [key: string]: unknown;
}

export function docsGenerationSummary(
  client: OctriClient,
  projectId: string,
): Promise<GenerationSummary> {
  return client.request(`/projects/${projectId}/doc-pages/generation-summary`);
}

/**
 * Rebuilds doc pages. `missing` leaves fingerprints alone and lets the freshness
 * classifier decide; `all` drops them so every page is rewritten.
 */
export function generateDocPages(
  client: OctriClient,
  projectId: string,
  mode: "missing" | "all",
  clearOverrides: boolean,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/doc-pages/generate`, {
    method: "POST",
    body: { mode, clearOverrides },
    timeoutMs: 300_000,
  });
}

export function regenerateDocPage(
  client: OctriClient,
  projectId: string,
  docPageId: string,
): Promise<Record<string, unknown>> {
  return client.request(
    `/projects/${projectId}/doc-pages/${docPageId}/regenerate`,
    { method: "POST", body: {}, timeoutMs: 300_000 },
  );
}

export function publishDocPageDraft(
  client: OctriClient,
  projectId: string,
  docPageId: string,
): Promise<Record<string, unknown>> {
  return client.request(
    `/projects/${projectId}/doc-pages/${docPageId}/draft/publish`,
    { method: "POST", body: {} },
  );
}

export function setDocPageTitle(
  client: OctriClient,
  projectId: string,
  docPageId: string,
  title: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/doc-pages/${docPageId}/title`, {
    method: "PATCH",
    body: { title },
  });
}

export interface NavTab {
  id?: string;
  title?: string;
  label?: string;
  slug?: string;
  kind?: string;
  hidden?: boolean;
  /** The tab's folders; rows live in each folder's `items`. */
  sections?: unknown[];
  items?: unknown[];
}

export type NavButtonStyle = "plain" | "outline" | "primary";

export interface NavButton {
  label: string;
  url: string;
  style: NavButtonStyle;
}

export function getNav(
  client: OctriClient,
  projectId: string,
): Promise<{
  sections: unknown;
  tabs: NavTab[];
  hasDraft: boolean;
  buttons?: NavButton[];
}> {
  return client.request(`/projects/${projectId}/nav`);
}

export function publishNav(
  client: OctriClient,
  projectId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/nav/publish`, {
    method: "POST",
    body: {},
  });
}

export interface Guide {
  id: string;
  title: string;
  slug: string;
  groupId: string | null;
  order?: number;
  published: boolean;
  hasUnpublishedChanges: boolean;
}

export async function listGuides(
  client: OctriClient,
  projectId: string,
): Promise<Guide[]> {
  const body = await client.request<{ guides?: Guide[] }>(
    `/projects/${projectId}/guides`,
  );
  return body.guides ?? [];
}

export function getGuide(
  client: OctriClient,
  projectId: string,
  guideId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/guides/${guideId}`);
}

/** A new guide, saved as an unpublished draft. */
export function createGuide(
  client: OctriClient,
  projectId: string,
  guide: { title: string; slug: string; bodyMdx: string; groupId?: string },
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/guides`, {
    method: "POST",
    body: { ...guide, published: false },
  });
}

/** Saves changes to a guide's draft; readers see them once it is published. */
export function updateGuide(
  client: OctriClient,
  projectId: string,
  guideId: string,
  changes: { title?: string; slug?: string; bodyMdx?: string },
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/guides/${guideId}`, {
    method: "PATCH",
    body: changes,
  });
}

export function publishGuide(
  client: OctriClient,
  projectId: string,
  guideId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/guides/${guideId}/publish`, {
    method: "POST",
    body: {},
  });
}

export interface DocsVersion {
  specId: string;
  version: string;
  versionLabel?: string;
  publishedAt?: string;
  endpointCount?: number;
  isCurrent?: boolean;
}

export async function listVersions(
  client: OctriClient,
  projectId: string,
): Promise<DocsVersion[]> {
  const body = await client.request<{ versions?: DocsVersion[] }>(
    `/projects/${projectId}/versions`,
  );
  return body.versions ?? [];
}

export function publishVersion(
  client: OctriClient,
  projectId: string,
  specId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/versions/${specId}/publish`, {
    method: "POST",
    body: {},
  });
}

export function unpublishVersion(
  client: OctriClient,
  projectId: string,
  specId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/versions/${specId}/unpublish`, {
    method: "DELETE",
  });
}

export function labelVersion(
  client: OctriClient,
  projectId: string,
  specId: string,
  versionLabel: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/versions/${specId}/label`, {
    method: "PATCH",
    body: { versionLabel },
  });
}

export function setDefaultVersion(
  client: OctriClient,
  projectId: string,
  specId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/versions/default`, {
    method: "PATCH",
    body: { specId },
  });
}

export interface CustomDomain {
  cnameTarget: string;
  domain: {
    hostname: string;
    status: "pending_verification" | "verified" | "failed";
    addedAt?: string;
    verifiedAt?: string | null;
    lastError?: string | null;
  } | null;
  instructions: {
    cnameRecord: { type: string; name: string; value: string };
    txtRecord: { type: string; name: string; value: string };
  } | null;
}

export function getCustomDomain(
  client: OctriClient,
  projectId: string,
): Promise<CustomDomain> {
  return client.request(`/projects/${projectId}/custom-domain`);
}

export function setCustomDomain(
  client: OctriClient,
  projectId: string,
  hostname: string,
): Promise<CustomDomain> {
  return client.request(`/projects/${projectId}/custom-domain`, {
    method: "POST",
    body: { hostname },
  });
}

export function verifyCustomDomain(
  client: OctriClient,
  projectId: string,
): Promise<CustomDomain> {
  return client.request(`/projects/${projectId}/custom-domain/verify`, {
    method: "POST",
    body: {},
    timeoutMs: 60_000,
  });
}

export function removeCustomDomain(
  client: OctriClient,
  projectId: string,
): Promise<unknown> {
  return client.request(`/projects/${projectId}/custom-domain`, {
    method: "DELETE",
  });
}

// ─── GitHub spec sync ─────────────────────────────────────────────────────────

export interface GitHubStatus {
  connected: boolean;
  autoSync: boolean;
  reverseSyncSpec?: boolean;
  owner?: string;
  repo?: string;
  branch?: string;
  specPath?: string;
  webhookId?: string;
  lastSyncedAt?: string;
  lastSyncedSha?: string;
  docsSync?: GitHubDocsSync;
}

/** Docs sync on push: repo MDX/Markdown under `folder` rewrites page drafts. */
export interface GitHubDocsSync {
  enabled: boolean;
  /** Below the repo root, with a trailing slash; "" is the whole repo. */
  folder: string;
  links: { repoPath: string; guideId: string }[];
  lastSyncedAt?: string;
  lastSyncedSha?: string;
  lastError?: string;
}

export function githubStatus(
  client: OctriClient,
  projectId: string,
): Promise<GitHubStatus> {
  return client.request(`/projects/${projectId}/github/status`);
}

export function githubConnect(
  client: OctriClient,
  projectId: string,
  body: { owner: string; repo: string; branch: string; specPath: string },
): Promise<GitHubStatus> {
  return client.request(`/projects/${projectId}/github/connect`, {
    method: "POST",
    body,
    timeoutMs: 120_000,
  });
}

export function githubDisconnect(
  client: OctriClient,
  projectId: string,
): Promise<unknown> {
  return client.request(`/projects/${projectId}/github/disconnect`, {
    method: "DELETE",
  });
}

export function githubSyncNow(
  client: OctriClient,
  projectId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/github/sync-now`, {
    method: "POST",
    body: {},
    timeoutMs: 180_000,
  });
}

export function githubSyncToggle(
  client: OctriClient,
  projectId: string,
  autoSync: boolean,
): Promise<GitHubStatus> {
  return client.request(`/projects/${projectId}/github/sync-toggle`, {
    method: "PATCH",
    body: { autoSync },
  });
}

export function githubAppStatus(
  client: OctriClient,
  projectId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/github/app/status`);
}

// ─── Generation jobs ──────────────────────────────────────────────────────────

export interface JobSummary {
  total: number;
  queued: number;
  processing: number;
  complete: number;
  failed: number;
}

export function jobSummary(
  client: OctriClient,
  projectId: string,
): Promise<JobSummary> {
  return client.request(`/projects/${projectId}/jobs`);
}

export function getJob(
  client: OctriClient,
  projectId: string,
  jobId: string,
): Promise<Record<string, unknown>> {
  return client.request(`/projects/${projectId}/jobs/${jobId}`);
}

// ─── README quickstart ────────────────────────────────────────────────────────

/** Slugs of the endpoints marked as the README quickstart. */
export function quickstartSlugs(endpoints: Record<string, unknown>): string[] {
  return Object.entries(endpoints)
    .filter(
      ([, config]) =>
        (config as { quickstart?: unknown } | null)?.quickstart === true,
    )
    .map(([slug]) => slug);
}

/**
 * An endpoint's slug from what a person or agent typed: the slug itself, an
 * operationId, or `METHOD /path`. A slug the project's SDK settings already
 * hold resolves without parsing the spec, which a large spec can refuse.
 */
export async function resolveEndpointSlug(
  client: OctriClient,
  projectId: string,
  typed: string,
  knownSlugs: readonly string[] = [],
): Promise<string> {
  const wanted = typed.trim();
  if (knownSlugs.includes(wanted)) return wanted;
  const operations = await listOperations(client, projectId);
  const [method, path] = wanted.split(/\s+/, 2);
  const match = operations.find(
    (op) =>
      op.slug === wanted ||
      op.operationId === wanted ||
      (path !== undefined &&
        op.method.toUpperCase() === method?.toUpperCase() &&
        op.path === path),
  );
  if (match?.slug === undefined) {
    throw new Error(`No endpoint "${wanted}".`);
  }
  return match.slug;
}

/**
 * Marks or unmarks an endpoint as the README quickstart. It is per-endpoint
 * SDK config, so this publishes the settings at the next revision, the same
 * write `sdk settings set` makes.
 */
export async function setQuickstart(
  client: OctriClient,
  projectId: string,
  endpointRef: string,
  on: boolean,
  changelog?: string,
): Promise<{ slug: string; revision: number }> {
  const bundle = await getSdkSettings(client, projectId);
  const slug = await resolveEndpointSlug(
    client,
    projectId,
    endpointRef,
    Object.keys(bundle.sdkEndpoints),
  );

  const endpoints = { ...bundle.sdkEndpoints };
  const config = {
    ...((endpoints[slug] as Record<string, unknown> | undefined) ?? {}),
  };
  if (on) config["quickstart"] = true;
  else delete config["quickstart"];
  endpoints[slug] = config;

  await putSdkSettings(client, projectId, {
    settings: bundle.sdkSettings,
    endpoints,
    revision: bundle.revision,
    ...(changelog === undefined ? {} : { changelog }),
  });
  return { slug, revision: bundle.revision + 1 };
}

// ─── Binary downloads ─────────────────────────────────────────────────────────

/**
 * GET a binary body (a zip, a report file). `raw` hands back the Response
 * unchecked, so a failed request is turned into the same ApiError a JSON
 * route would raise.
 */
export async function downloadBytes(
  client: OctriClient,
  path: string,
  timeoutMs = 120_000,
): Promise<{ bytes: Buffer; filename: string | undefined }> {
  const response = await client.request<Response>(path, { raw: true, timeoutMs });
  if (!response.ok) {
    const text = await response.text();
    let message = `Download failed (${response.status})`;
    let code = String(response.status);
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; message?: string };
      };
      message = parsed.error?.message ?? message;
      code = parsed.error?.code ?? code;
    } catch {
      // Not JSON: keep the status line.
    }
    throw new ApiError(message, response.status, code, text, path);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1];
  return { bytes: Buffer.from(await response.arrayBuffer()), filename };
}

// ─── MCP server management ────────────────────────────────────────────────────

/** One operation tool as the owner sees it: `off` tools included. */
export interface McpOwnerTool {
  /** Stable endpoint slug; the key permissions are stored under. */
  slug: string;
  name: string;
  description?: string;
  deprecated?: boolean;
  http: { method: string; path: string };
  policy?: McpToolPolicy;
  destructive?: boolean;
}

export interface McpPolicyEntry {
  policy?: McpToolPolicy;
  destructive?: boolean;
}

export interface McpOwnerTools {
  tools: McpOwnerTool[];
  policies: Record<string, McpPolicyEntry>;
  policiesRevision: number;
}

export function getMcpOwnerTools(
  client: OctriClient,
  projectId: string,
): Promise<McpOwnerTools> {
  return client.request(`/projects/${projectId}/mcp/tools`);
}

/**
 * Publishes the whole permission map. `revision` is the one read with it; a
 * teammate's publish in between makes the API answer 409 instead of
 * overwriting their change.
 */
export function publishMcpPolicies(
  client: OctriClient,
  projectId: string,
  policies: Record<string, McpPolicyEntry>,
  revision: number,
): Promise<{
  policies: Record<string, McpPolicyEntry>;
  policiesRevision: number;
}> {
  return client.request(`/projects/${projectId}/mcp/policies`, {
    method: "PUT",
    body: { policies, revision },
  });
}

/** One tool quality finding, as `GET /projects/:id/mcp/quality` reports it. */
export interface McpQualityFinding {
  key: string;
  ruleId: string;
  severity: "high" | "medium" | "advice" | "info";
  message: string;
  suggestions?: {
    target: { kind: "name" | "description" | "field"; field?: string; inputName?: string };
    before?: string;
    after: string;
    source: "rule" | "ai";
    needsEdit: boolean;
  }[];
}

export interface McpQualityTool {
  key: string;
  kind: "operation" | "chain";
  slug: string;
  name: string;
  /** Out of 10. */
  score: number;
  grade: string;
  tokens: number;
  findings: McpQualityFinding[];
}

/** The tool quality score of what agents are served, out of 10, graded A to F. */
export interface McpQualityReport {
  score: number | null;
  grade: string | null;
  maxScore: number;
  definitions: number | null;
  coherence: number | null;
  mode: "all" | "search";
  tokens: { definitions: number; listed: number };
  /** Worst first. */
  tools: McpQualityTool[];
  findings: McpQualityFinding[];
  byRule: { ruleId: string; title: string; findings: number }[];
}

export interface McpQualityResponse {
  report: McpQualityReport;
  /** Published scores, newest first. */
  history: { revision: number; score: number | null; createdAt: string }[];
  ignored: string[];
}

/** The MCP tool quality score. Read only: fixes are accepted on the MCP page and shipped by Publish. */
export function getMcpQuality(client: OctriClient, projectId: string): Promise<McpQualityResponse> {
  return client.request(`/projects/${projectId}/mcp/quality`);
}

// ─── MCP guide workflows ────────────────────────────────────────────────────
// Mirrors GuideWorkflowGuideRow and GuideWorkflowOrphan in @octri/shared
// (sdk/mcp-guide-workflows.ts).

export interface GuideWorkflowPublished {
  status: "current" | "stale" | "orphaned";
  tool?: string;
  prompt?: string;
  served: boolean;
}

export interface GuideWorkflowGuide {
  id: string;
  slug: string;
  group?: string;
  title: string;
  published: boolean;
  fingerprint?: string;
  calls: number;
  workflow?: GuideWorkflowPublished;
}

export interface GuideWorkflowsResponse {
  mode: "selected" | "all";
  guides: GuideWorkflowGuide[];
  orphans: (GuideWorkflowPublished & { guide: string; slug: string })[];
}

/** Which guides have workflow tools, and whether each is up to date. Read only. */
export function getMcpGuideWorkflows(client: OctriClient, projectId: string): Promise<GuideWorkflowsResponse> {
  return client.request(`/projects/${projectId}/mcp/guide-workflows`);
}

// ─── MCP agent test runs ────────────────────────────────────────────────────
// Real models given the draft tools and the project's sample tasks. Mirrors
// the shapes in @octri/shared (sdk/mcp-test-runs.ts) that this CLI reads.

/** Everything Publish would ship, in the publish body's own shape. */
export interface McpDraftBody {
  policies: Record<string, unknown>;
  overrides?: Record<string, unknown>;
  groups?: unknown[];
  customTools?: unknown[];
  prompts?: unknown[];
  resources?: unknown[];
  toolMode?: string;
  outageWarnings?: boolean;
  changeNotices?: boolean;
  practiceMode?: boolean;
  errorGuides?: Record<string, string>;
}

export type McpTestVerdict = "pass" | "flaky" | "fail";

export interface McpTestModelSummary {
  model: string;
  attempts: number;
  passed: number;
  passRate: number;
  tasksPassed: number;
  tasksFlaky: number;
  tasksFailed: number;
  verdict: McpTestVerdict;
  tokensPerTask: number;
  p95ModelMs: number;
}

export interface McpTestRunView {
  id: string;
  state: "queued" | "running" | "done" | "failed" | "cancelled";
  fingerprint: string;
  mode: "dry" | "live";
  models: string[];
  repeat: number;
  tasks: { id: string; prompt: string }[];
  attempts: { taskId: string; model: string; repeat: number; outcome: string; error?: string }[];
  total: number;
  summary?: {
    verdict: McpTestVerdict;
    models: McpTestModelSummary[];
    tasks: { taskId: string; model: string; passed: number; attempts: number; verdict: McpTestVerdict }[];
  };
  /** Credits the run was charged, once it ends. */
  credits?: number;
  error?: string;
  createdAt: string;
}

/** The published tools as the MCP page reads them, enough to rebuild the published draft. */
export interface McpPublishedListing extends McpDraftBody {
  policiesRevision: number;
}

export function getMcpPublishedListing(client: OctriClient, projectId: string): Promise<McpPublishedListing> {
  return client.request(`/projects/${projectId}/mcp/tools`);
}

/** The publish body's own keys from a listing, which carries the tools too. */
export function publishedMcpDraft(listing: McpPublishedListing): McpDraftBody {
  const draft: McpDraftBody = { policies: listing.policies };
  for (const key of ["overrides", "groups", "customTools", "prompts", "resources", "toolMode", "outageWarnings", "changeNotices", "practiceMode", "errorGuides"] as const) {
    if (listing[key] !== undefined) Object.assign(draft, { [key]: listing[key] });
  }
  return draft;
}

export function startMcpTestRun(
  client: OctriClient,
  projectId: string,
  body: { draft: McpDraftBody; models?: string[]; repeat?: number; taskIds?: string[] },
): Promise<McpTestRunView> {
  return client.request(`/projects/${projectId}/mcp/test-runs`, { method: "POST", body });
}

export function getMcpTestRun(client: OctriClient, projectId: string, runId: string): Promise<McpTestRunView> {
  return client.request(`/projects/${projectId}/mcp/test-runs/${runId}`);
}

export function saveMcpTestTasks(client: OctriClient, projectId: string, tasks: unknown[]): Promise<{ tasks: { id: string }[] }> {
  return client.request(`/projects/${projectId}/mcp/test-tasks`, { method: "PUT", body: { tasks } });
}

/** Reads run unasked; anything else asks first. Mirrors the API's default. */
export function defaultMcpPolicy(method: string): McpToolPolicy {
  return ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())
    ? "auto"
    : "confirm";
}

/**
 * Changes one tool's permission and publishes the map. `toolRef` is the tool
 * name or its endpoint slug. Read and write share one revision, so a
 * teammate's publish in between fails with 409 instead of being lost.
 */
export async function setMcpToolPolicy(
  client: OctriClient,
  projectId: string,
  toolRef: string,
  change: McpPolicyEntry,
): Promise<{ tool: McpOwnerTool; entry: McpPolicyEntry; policiesRevision: number }> {
  const current = await getMcpOwnerTools(client, projectId);
  const tool = current.tools.find((t) => t.name === toolRef || t.slug === toolRef);
  if (tool === undefined) {
    throw new Error(`No MCP tool named "${toolRef}".`);
  }
  const entry: McpPolicyEntry = { ...current.policies[tool.slug], ...change };
  const result = await publishMcpPolicies(
    client,
    projectId,
    { ...current.policies, [tool.slug]: entry },
    current.policiesRevision,
  );
  return { tool, entry, policiesRevision: result.policiesRevision };
}

export interface McpToolUsage {
  tool: string;
  calls: number;
  ok: number;
  errors: number;
  declined: number;
  blocked: number;
  lastCalledAt: string;
  clients: string[];
}

export function getMcpUsage(
  client: OctriClient,
  projectId: string,
  days = 30,
): Promise<{ days: number; totalCalls: number; tools: McpToolUsage[] }> {
  return client.request(`/projects/${projectId}/mcp/usage`, {
    query: { days },
  });
}

export interface McpRecentCall {
  id: string;
  tool: string;
  outcome: "ok" | "error" | "declined" | "blocked" | "dry_run";
  calledAt: string;
  client?: string;
  durationMs?: number;
}

export async function listMcpCalls(
  client: OctriClient,
  projectId: string,
): Promise<McpRecentCall[]> {
  const body = await client.request<{ calls?: McpRecentCall[] }>(
    `/projects/${projectId}/mcp/calls`,
  );
  return body.calls ?? [];
}

export type McpPackageRegistry = "npm" | "pypi";

export interface McpPackageRelease {
  id: string;
  registry: McpPackageRegistry;
  packageName: string;
  version: string;
  status: "publishing" | "published" | "failed";
  toolCount: number;
  requestedAt: string;
  settledAt?: string;
  url?: string;
  error?: string;
}

/**
 * The project's MCP server as packages under the customer's own name: on npm,
 * the server itself; on PyPI, a command that connects to the hosted server.
 */
export interface McpPackage {
  packageName: string;
  binName: string;
  envPrefix: string;
  nextVersion: string;
  toolCount: number;
  npmLinked: boolean;
  /** Releases on both registries, newest first. */
  releases: McpPackageRelease[];
  pypi: { packageName: string; binName: string; envPrefix: string; nextVersion: string; linked: boolean; hosted: boolean };
}

export function getMcpPackage(
  client: OctriClient,
  projectId: string,
): Promise<McpPackage> {
  return client.request(`/projects/${projectId}/mcp/package`);
}

export function downloadMcpPackage(
  client: OctriClient,
  projectId: string,
  registry: McpPackageRegistry = "npm",
): Promise<{ bytes: Buffer; filename: string | undefined }> {
  return downloadBytes(client, `/projects/${projectId}/mcp/package/download${registry === "pypi" ? "?registry=pypi" : ""}`);
}

// ─── Claude Code plugin ─────────────────────────────────────────────────────
// Mirrors McpClaudePluginResponse in @octri/shared (sdk/mcp-claude-plugin.ts).

export interface McpClaudePlugin {
  settings: { enabled: boolean; server: "hosted" | "local"; practice: boolean; commands: "all" | "workflows" | "none"; excludedPrompts: string[]; github: { repo: string; autoSync: boolean } | null };
  planAllows: boolean;
  name: string;
  marketplaceName: string;
  version: string;
  marketplaceUrl: string | null;
  practice: boolean;
  localPackage: string;
  commands: { name: string; prompt: string; description: string; fromGuide: boolean }[];
  guides: { slug: string; title: string; included: boolean; trimmed: boolean }[];
  skillBytes: number;
  skillLines: number;
  github: { connected: boolean; account: string | null; repoUrl: string | null };
}

export function getMcpClaudePlugin(client: OctriClient, projectId: string): Promise<McpClaudePlugin> {
  return client.request(`/projects/${projectId}/mcp/plugin`);
}

export function downloadMcpClaudePlugin(
  client: OctriClient,
  projectId: string,
  variant: "main" | "practice",
): Promise<{ bytes: Buffer; filename: string | undefined }> {
  return downloadBytes(client, `/projects/${projectId}/mcp/plugin/download${variant === "practice" ? "?variant=practice" : ""}`);
}

/** Absent `version`: the next patch after the last published one. */
export function publishMcpPackage(
  client: OctriClient,
  projectId: string,
  version?: string,
  registry: McpPackageRegistry = "npm",
): Promise<McpPackageRelease> {
  return client.request(`/projects/${projectId}/mcp/package/publish`, {
    method: "POST",
    body: { ...(version !== undefined ? { version } : {}), ...(registry === "pypi" ? { registry } : {}) },
    timeoutMs: 180_000,
  });
}

// ─── Docs: redirects, home page, nav buttons ──────────────────────────────────

export interface DocsRedirect {
  /** The old path, optionally ending in `/*`. */
  from: string;
  /** Where readers go instead; ends in `/*` only when `from` does. */
  to: string;
  /** A page's own redirect (set from its Rename dialog). */
  force?: boolean;
}

/**
 * `redirects` is the working copy: the draft when one is pending, otherwise
 * what is live. `POST /nav/publish` moves a draft live.
 */
export interface DocsRedirects {
  redirects: DocsRedirect[];
  published: DocsRedirect[];
  pending: boolean;
}

export function getRedirects(
  client: OctriClient,
  projectId: string,
): Promise<DocsRedirects> {
  return client.request(`/projects/${projectId}/redirects`);
}

/** Replaces the drafted list, in order. */
export function putRedirects(
  client: OctriClient,
  projectId: string,
  redirects: DocsRedirect[],
): Promise<DocsRedirects> {
  return client.request(`/projects/${projectId}/redirects`, {
    method: "PUT",
    body: { redirects },
  });
}

export interface DocsHomeSetting {
  guideId: string;
  hideSidebar: boolean;
}

/** Same working-copy shape as redirects: drafted until `nav publish`. */
export interface DocsHome {
  home: DocsHomeSetting | null;
  published: DocsHomeSetting | null;
  pending: boolean;
}

export function getDocsHome(
  client: OctriClient,
  projectId: string,
): Promise<DocsHome> {
  return client.request(`/projects/${projectId}/home`);
}

/** `guideId: null` drafts "no home page". */
export function putDocsHome(
  client: OctriClient,
  projectId: string,
  guideId: string | null,
  hideSidebar?: boolean,
): Promise<DocsHome> {
  return client.request(`/projects/${projectId}/home`, {
    method: "PUT",
    body: { guideId, ...(hideSidebar === undefined ? {} : { hideSidebar }) },
  });
}

/** Buttons have no draft: they apply on save. At most three. */
export async function putNavButtons(
  client: OctriClient,
  projectId: string,
  buttons: NavButton[],
): Promise<NavButton[]> {
  const body = await client.request<{ buttons?: NavButton[] }>(
    `/projects/${projectId}/nav/buttons`,
    { method: "PUT", body: { buttons } },
  );
  return body.buttons ?? [];
}

// ─── Docs: nav tabs, appearance, SEO, socials, playground, custom code ────────
//
// The rest of what the studio's octri.json carries. Only the nav tabs are
// drafted; every other setting here applies on save.

/**
 * Drafts the sidebar: the whole tab list, in order. Buttons are left out so
 * they stay as they are (they have no draft). Readers see it after
 * `POST /nav/publish`.
 */
export function putNavTabs(
  client: OctriClient,
  projectId: string,
  tabs: unknown[],
  sections: unknown[] = [],
): Promise<{ sections: unknown; tabs: NavTab[]; hasDraft: boolean }> {
  return client.request(`/projects/${projectId}/nav`, {
    method: "PUT",
    body: { sections, tabs },
  });
}

/** The docs settings stored on the project itself. */
export interface DocsSettings {
  theme: Record<string, unknown>;
  seo: Record<string, unknown>;
  socials: Record<string, unknown>;
  feedbackEnabled: boolean;
  /** "Suggest edits" on pages synced from the public repository. */
  suggestEditsEnabled: boolean;
  /** "Raise issue", a new issue on the public repository. */
  raiseIssueEnabled: boolean;
}

/** Per key: a key left out is unchanged. `socials.custom` replaces the whole list. */
export interface DocsSettingsPatch {
  theme?: Record<string, unknown>;
  seo?: Record<string, unknown>;
  socials?: Record<string, unknown>;
  feedbackEnabled?: boolean;
  suggestEditsEnabled?: boolean;
  raiseIssueEnabled?: boolean;
}

function docsSettingsOf(project: Record<string, unknown> | undefined): DocsSettings {
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    theme: record(project?.["theme"]),
    seo: record(project?.["seo"]),
    socials: record(project?.["socials"]),
    feedbackEnabled: project?.["feedbackEnabled"] === true,
    suggestEditsEnabled: project?.["suggestEditsEnabled"] === true,
    raiseIssueEnabled: project?.["raiseIssueEnabled"] === true,
  };
}

export async function getDocsSettings(
  client: OctriClient,
  projectId: string,
): Promise<DocsSettings> {
  const body = await client.request<{ project?: Record<string, unknown> }>(
    `/projects/${projectId}`,
  );
  return docsSettingsOf(body.project);
}

/** Applies at once: the docs site's caches are purged by the same request. */
export async function updateDocsSettings(
  client: OctriClient,
  projectId: string,
  patch: DocsSettingsPatch,
): Promise<DocsSettings> {
  const body = await client.request<{ project?: Record<string, unknown> }>(
    `/projects/${projectId}`,
    { method: "PATCH", body: patch },
  );
  return docsSettingsOf(body.project);
}

export interface PlaygroundSettings {
  enabled: boolean;
  /** "" inherits the project's API base URL. */
  baseUrl: string;
  /** `type: "inherit"` defers to the project's API auth. */
  defaultAuth: { type: string; headerName: string };
  allowedOrigins: string[];
  requestTimeoutMs: number;
}

/** `effective` is what a request will actually use once inheritance is folded in. */
export interface Playground {
  playground: PlaygroundSettings;
  projectApi?: unknown;
  effective?: { baseUrl: string; auth: unknown };
}

export function getPlayground(
  client: OctriClient,
  projectId: string,
): Promise<Playground> {
  return client.request(`/projects/${projectId}/playground`);
}

/** `defaultAuth` must be sent whole: type and header name together. */
export function updatePlayground(
  client: OctriClient,
  projectId: string,
  patch: Partial<PlaygroundSettings>,
): Promise<Playground> {
  return client.request(`/projects/${projectId}/playground`, {
    method: "PATCH",
    body: patch,
  });
}

export interface CustomCodeSettings {
  enabled: boolean;
  css: string;
  headHtml: string;
  bodyEndHtml: string;
}

export async function getCustomCode(
  client: OctriClient,
  projectId: string,
): Promise<CustomCodeSettings> {
  const body = await client.request<{ customCode: CustomCodeSettings }>(
    `/projects/${projectId}/custom-code`,
  );
  return body.customCode;
}

/** Growth plan and above; the API refuses it on a plan without custom code. */
export async function updateCustomCode(
  client: OctriClient,
  projectId: string,
  patch: Partial<CustomCodeSettings>,
): Promise<CustomCodeSettings> {
  const body = await client.request<{ customCode: CustomCodeSettings }>(
    `/projects/${projectId}/custom-code`,
    { method: "PATCH", body: patch },
  );
  return body.customCode;
}

// ─── Docs: custom components ──────────────────────────────────────────────────

export interface ComponentProp {
  name: string;
  type: "string" | "number" | "boolean" | "color" | "node" | "select";
  defaultValue?: string;
  description?: string;
  options?: string[];
}

export interface DocsComponent {
  id: string;
  name: string;
  description: string;
  props: ComponentProp[];
  sourceType: "visual" | "mdx";
  tree?: unknown;
  sourceMdx?: string;
  customCss?: string;
  version?: number;
}

/** What a create or update sends. A visual component sends its JSX. */
export interface ComponentInput {
  name?: string;
  description?: string;
  props?: ComponentProp[];
  sourceType?: "visual" | "mdx";
  sourceJsx?: string;
  sourceMdx?: string;
  customCss?: string;
}

export async function listComponents(
  client: OctriClient,
  projectId: string,
): Promise<DocsComponent[]> {
  const body = await client.request<{ components?: DocsComponent[] }>(
    `/projects/${projectId}/components`,
  );
  return body.components ?? [];
}

export async function listBuiltInComponents(
  client: OctriClient,
  projectId: string,
): Promise<string[]> {
  const body = await client.request<{ components?: string[] }>(
    `/projects/${projectId}/components/built-in`,
  );
  return body.components ?? [];
}

export async function getComponent(
  client: OctriClient,
  projectId: string,
  componentId: string,
): Promise<DocsComponent> {
  const body = await client.request<{ component: DocsComponent }>(
    `/projects/${projectId}/components/${encodeURIComponent(componentId)}`,
  );
  return body.component;
}

export function createComponent(
  client: OctriClient,
  projectId: string,
  input: ComponentInput,
): Promise<{ component: DocsComponent; warnings?: string[] }> {
  return client.request(`/projects/${projectId}/components`, {
    method: "POST",
    body: input,
  });
}

export function updateComponent(
  client: OctriClient,
  projectId: string,
  componentId: string,
  input: ComponentInput,
): Promise<{ component: DocsComponent; warnings?: string[] }> {
  return client.request(
    `/projects/${projectId}/components/${encodeURIComponent(componentId)}`,
    { method: "PATCH", body: input },
  );
}

/** Finds a component by name first, then by id. */
export async function findComponent(
  client: OctriClient,
  projectId: string,
  ref: string,
): Promise<DocsComponent | undefined> {
  const components = await listComponents(client, projectId);
  return components.find((c) => c.name === ref) ?? components.find((c) => c.id === ref);
}

/** Create-or-update by name, so a repo's components push without ids. */
export async function saveComponent(
  client: OctriClient,
  projectId: string,
  name: string,
  input: ComponentInput,
): Promise<{ created: boolean; component: DocsComponent; warnings?: string[] }> {
  const existing = await findComponent(client, projectId, name);
  const result =
    existing === undefined
      ? await createComponent(client, projectId, { name, ...input })
      : await updateComponent(client, projectId, existing.id, input);
  return { created: existing === undefined, ...result };
}

export function deleteComponent(
  client: OctriClient,
  projectId: string,
  componentId: string,
): Promise<unknown> {
  return client.request(
    `/projects/${projectId}/components/${encodeURIComponent(componentId)}`,
    { method: "DELETE" },
  );
}

// ─── Draft endpoints ──────────────────────────────────────────────────────────

/** An endpoint added, or marked for removal, ahead of the next docs publish. */
export interface DraftEndpoint {
  id: string;
  action: "add" | "delete";
  method: string;
  path: string;
  summary: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export async function listDraftEndpoints(
  client: OctriClient,
  projectId: string,
): Promise<DraftEndpoint[]> {
  const body = await client.request<{ drafts?: DraftEndpoint[] }>(
    `/projects/${projectId}/draft-endpoints`,
  );
  return body.drafts ?? [];
}

export async function createDraftEndpoint(
  client: OctriClient,
  projectId: string,
  input: { method: string; path: string; summary: string; description?: string },
): Promise<DraftEndpoint> {
  const body = await client.request<{ draft: DraftEndpoint }>(
    `/projects/${projectId}/draft-endpoints`,
    { method: "POST", body: input },
  );
  return body.draft;
}

/** Marks an endpoint the spec already has for removal on the next publish. */
export async function markEndpointDeletion(
  client: OctriClient,
  projectId: string,
  input: { method: string; path: string },
): Promise<DraftEndpoint> {
  const body = await client.request<{ draft: DraftEndpoint }>(
    `/projects/${projectId}/draft-endpoints/deletions`,
    { method: "POST", body: input },
  );
  return body.draft;
}

export async function updateDraftEndpoint(
  client: OctriClient,
  projectId: string,
  draftId: string,
  input: { summary?: string; description?: string },
): Promise<DraftEndpoint> {
  const body = await client.request<{ draft: DraftEndpoint }>(
    `/projects/${projectId}/draft-endpoints/${encodeURIComponent(draftId)}`,
    { method: "PATCH", body: input },
  );
  return body.draft;
}

export function discardDraftEndpoint(
  client: OctriClient,
  projectId: string,
  draftId: string,
): Promise<unknown> {
  return client.request(
    `/projects/${projectId}/draft-endpoints/${encodeURIComponent(draftId)}`,
    { method: "DELETE" },
  );
}

/**
 * Writes every draft into the spec as a new version. `published` is null when
 * there was nothing to apply. `commitToGithub` overrides the docs setting for
 * this publish only.
 */
export function publishDraftEndpoints(
  client: OctriClient,
  projectId: string,
  commitToGithub?: boolean,
): Promise<{
  published: {
    specId: string;
    endpointCount: number;
    added: number;
    removed: number;
  } | null;
}> {
  return client.request(`/projects/${projectId}/draft-endpoints/publish`, {
    method: "POST",
    body: commitToGithub === undefined ? {} : { commitToGithub },
    timeoutMs: 180_000,
  });
}

// ─── Project webhooks ─────────────────────────────────────────────────────────

export type WebhookType = "slack" | "discord" | "teams" | "generic";

export interface Webhook {
  id: string;
  type: WebhookType;
  label: string;
  events: string[];
  enabled: boolean;
  /** Origin and first path segment only: the full URL is stored encrypted. */
  urlPreview: string;
  lastDeliveryAt?: string | null;
  lastDeliveryStatus?: string | null;
  consecutiveFailures?: number;
  createdAt?: string;
}

export async function listWebhooks(
  client: OctriClient,
  projectId: string,
): Promise<Webhook[]> {
  const body = await client.request<{ webhooks?: Webhook[] }>(
    `/projects/${projectId}/webhooks`,
    { query: { limit: 100 } },
  );
  return body.webhooks ?? [];
}

export async function listWebhookEvents(
  client: OctriClient,
  projectId: string,
): Promise<string[]> {
  const body = await client.request<{ events?: string[] }>(
    `/projects/${projectId}/webhooks/events`,
  );
  return body.events ?? [];
}

/** The signing secret comes back once, here, and never again. */
export function createWebhook(
  client: OctriClient,
  projectId: string,
  input: {
    type: WebhookType;
    url: string;
    events: string[];
    label: string;
    enabled?: boolean;
  },
): Promise<{ webhook: Webhook; signingSecret: string }> {
  return client.request(`/projects/${projectId}/webhooks`, {
    method: "POST",
    body: input,
  });
}

export async function updateWebhook(
  client: OctriClient,
  projectId: string,
  webhookId: string,
  input: { url?: string; events?: string[]; label?: string; enabled?: boolean },
): Promise<Webhook> {
  const body = await client.request<{ webhook: Webhook }>(
    `/projects/${projectId}/webhooks/${encodeURIComponent(webhookId)}`,
    { method: "PATCH", body: input },
  );
  return body.webhook;
}

export function deleteWebhook(
  client: OctriClient,
  projectId: string,
  webhookId: string,
): Promise<unknown> {
  return client.request(
    `/projects/${projectId}/webhooks/${encodeURIComponent(webhookId)}`,
    { method: "DELETE" },
  );
}

/** Queues a `test.ping` delivery; its result shows up in the deliveries. */
export function testWebhook(
  client: OctriClient,
  projectId: string,
  webhookId: string,
): Promise<{ queued: boolean }> {
  return client.request(
    `/projects/${projectId}/webhooks/${encodeURIComponent(webhookId)}/test`,
    { method: "POST", body: {} },
  );
}

export interface WebhookDelivery {
  id: string;
  event: string;
  status: "success" | "failure";
  httpCode?: number;
  error?: string;
  attempt: number;
  attemptedAt: string;
  durationMs?: number;
}

export function listWebhookDeliveries(
  client: OctriClient,
  projectId: string,
  webhookId: string,
  options: { limit?: number; status?: "success" | "failure" } = {},
): Promise<{ deliveries: WebhookDelivery[]; total: number }> {
  return client.request(
    `/projects/${projectId}/webhooks/${encodeURIComponent(webhookId)}/deliveries`,
    { query: { limit: options.limit ?? 25, status: options.status } },
  );
}

// ─── Spec converter and audit source ──────────────────────────────────────────

export interface ConverterSource {
  specId: string | null;
  /** The current spec's raw text. */
  content: string | null;
  importTargets: string[];
  maxReportBytes: number;
  /** Set when the current spec came from a converter import. */
  conversionArtifactId: string | null;
}

export function getConverterSource(
  client: OctriClient,
  projectId: string,
): Promise<ConverterSource> {
  return client.request(`/projects/${projectId}/sdk/converter/source`);
}

/**
 * Imports a conversion report exported from the spec converter. The API
 * re-runs the conversion from the report and ingests the result as the new
 * current spec, but only while `expectedCurrentSpecId` is still current.
 */
export function importConversion(
  client: OctriClient,
  projectId: string,
  reportJson: string,
  expectedCurrentSpecId: string | null,
): Promise<{ specId: string; artifactId: string; jobs: string[] }> {
  return client.request(`/projects/${projectId}/sdk/converter/import`, {
    method: "POST",
    body: { reportJson, expectedCurrentSpecId },
    timeoutMs: 120_000,
  });
}

/** The stored conversion report behind a converted spec. */
export function downloadConversionReport(
  client: OctriClient,
  projectId: string,
  artifactId: string,
): Promise<{ bytes: Buffer; filename: string | undefined }> {
  return downloadBytes(
    client,
    `/projects/${projectId}/sdk/converter/artifacts/${encodeURIComponent(artifactId)}`,
  );
}

/** The current spec's raw text with the audit rules the project ignores. */
export function getAuditSource(
  client: OctriClient,
  projectId: string,
): Promise<{ specId: string; content: string; ignored: unknown }> {
  return client.request(`/projects/${projectId}/sdk/audit/source`);
}

// ─── GitHub docs pull and sync ────────────────────────────────────────────────

export interface GitHubDocsListing {
  owner: string;
  repo: string;
  branch: string;
  files: { path: string; size: number }[];
  truncated: boolean;
}

/** The connected repo's `.mdx` and `.md` files. */
export function listGithubDocsFiles(
  client: OctriClient,
  projectId: string,
): Promise<GitHubDocsListing> {
  return client.request(`/projects/${projectId}/github/docs-files`, {
    timeoutMs: 120_000,
  });
}

export function readGithubDocsFiles(
  client: OctriClient,
  projectId: string,
  paths: string[],
): Promise<{
  files: { path: string; content: string }[];
  skipped: { path: string; reason: "not_found" | "too_large" }[];
}> {
  return client.request(`/projects/${projectId}/github/docs-files/read`, {
    method: "POST",
    body: { paths },
    timeoutMs: 120_000,
  });
}

/** Pushes still only rewrite drafts: a page reaches readers on Publish. */
export function setGithubDocsSync(
  client: OctriClient,
  projectId: string,
  enabled: boolean,
  folder: string,
): Promise<GitHubStatus> {
  return client.request(`/projects/${projectId}/github/docs-sync`, {
    method: "PUT",
    body: { enabled, folder },
  });
}

// ─── MCP custom domain ────────────────────────────────────────────────────────
// Mirrors McpDomainResponse in @octri/shared (sdk/mcp-domain.ts). Applied at
// once, not at Publish: DNS verification is the gate, as for the docs domain.

export interface McpDomain {
  cnameTarget: string;
  domain: {
    hostname: string;
    status: "pending_verification" | "verified" | "failed";
    addedAt: string;
    verifiedAt: string | null;
    lastCheckedAt: string | null;
    lastError: string | null;
    certificate: { status: "pending" | "active" | "failed" | "unmanaged"; detail: string | null };
  } | null;
  instructions: {
    cnameRecord: { type: "CNAME"; name: string; value: string };
    txtRecord: { type: "TXT"; name: string; value: string };
  } | null;
  /** The hosted MCP address on the custom host, once it serves. */
  url: string | null;
}

export function getMcpDomain(client: OctriClient, projectId: string): Promise<McpDomain> {
  return client.request(`/projects/${projectId}/mcp/domain`);
}

export function setMcpDomain(client: OctriClient, projectId: string, hostname: string): Promise<McpDomain> {
  return client.request(`/projects/${projectId}/mcp/domain`, { method: "POST", body: { hostname } });
}

/** A failed check answers non-2xx, so it throws as an ApiError with the reason. */
export function verifyMcpDomain(client: OctriClient, projectId: string): Promise<McpDomain> {
  return client.request(`/projects/${projectId}/mcp/domain/verify`, { method: "POST", body: {}, timeoutMs: 60_000 });
}

export function removeMcpDomain(client: OctriClient, projectId: string): Promise<McpDomain> {
  return client.request(`/projects/${projectId}/mcp/domain`, { method: "DELETE" });
}

// ─── MCP installations ────────────────────────────────────────────────────────
// Mirrors @octri/shared (sdk/mcp-installations.ts). Not behind Publish: an
// installation is a credential, like an API key, and works once made.

export type McpInstallationCredential =
  | { kind: "apiKey"; key: string; headerName?: string }
  | { kind: "bearer"; token: string }
  | { kind: "basic"; username: string; password: string };

export interface McpInstallationAccess {
  token: boolean;
  team: boolean;
  link: boolean;
}

export interface McpInstallationLimits {
  readOnly: boolean;
  deniedTools: string[];
  dryRun: boolean;
}

export interface McpInstallation {
  id: string;
  name: string;
  url: string;
  scheme: McpInstallationCredential["kind"];
  headerName: string | null;
  credentialHint: string;
  access: McpInstallationAccess;
  limits: McpInstallationLimits;
  tokenHint: string | null;
  connections: number;
  createdAt: string;
  createdByEmail: string | null;
  lastUsedAt: string | null;
  keyReplacedAt: string | null;
  tokenRotatedAt: string | null;
}

/** A create or a rotation: `token` is shown this once, null when nothing was issued. */
export interface McpInstallationSecret {
  installation: McpInstallation;
  token: string | null;
}

/** Mirrors McpConnection in @octri/shared (sdk/mcp-auth.ts). */
export interface McpConnection {
  id: string;
  clientName: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  needsReauth: boolean;
}

export interface McpOwnConnection extends McpConnection {
  installationId: string;
  installationName: string;
}

const installationPath = (projectId: string, installationId?: string): string =>
  `/projects/${projectId}/mcp/installations${installationId === undefined ? "" : `/${encodeURIComponent(installationId)}`}`;

export async function listMcpInstallations(client: OctriClient, projectId: string): Promise<McpInstallation[]> {
  const body = await client.request<{ installations: McpInstallation[] }>(installationPath(projectId));
  return body.installations;
}

export function createMcpInstallation(
  client: OctriClient,
  projectId: string,
  input: { name: string; credential: McpInstallationCredential; access: McpInstallationAccess; limits: McpInstallationLimits },
): Promise<McpInstallationSecret> {
  return client.request(installationPath(projectId), { method: "POST", body: input });
}

export function updateMcpInstallation(
  client: OctriClient,
  projectId: string,
  installationId: string,
  change: { name?: string; access?: McpInstallationAccess; limits?: McpInstallationLimits },
): Promise<McpInstallationSecret> {
  return client.request(installationPath(projectId, installationId), { method: "PATCH", body: change });
}

export function replaceMcpInstallationCredential(
  client: OctriClient,
  projectId: string,
  installationId: string,
  credential: McpInstallationCredential,
): Promise<{ installation: McpInstallation }> {
  return client.request(`${installationPath(projectId, installationId)}/credential`, { method: "PUT", body: { credential } });
}

export function rotateMcpInstallationToken(
  client: OctriClient,
  projectId: string,
  installationId: string,
): Promise<McpInstallationSecret> {
  return client.request(`${installationPath(projectId, installationId)}/token`, { method: "POST", body: {} });
}

export function revokeMcpInstallation(client: OctriClient, projectId: string, installationId: string): Promise<unknown> {
  return client.request(installationPath(projectId, installationId), { method: "DELETE" });
}

export async function listMcpInstallationConnections(
  client: OctriClient,
  projectId: string,
  installationId: string,
): Promise<McpConnection[]> {
  const body = await client.request<{ connections: McpConnection[] }>(`${installationPath(projectId, installationId)}/connections`);
  return body.connections;
}

export function revokeMcpInstallationConnection(
  client: OctriClient,
  projectId: string,
  installationId: string,
  grantId: string,
): Promise<unknown> {
  return client.request(`${installationPath(projectId, installationId)}/connections/${encodeURIComponent(grantId)}`, {
    method: "DELETE",
  });
}

// ─── MCP sign-in connections ──────────────────────────────────────────────────

/** People signed in to the hosted server through Octri sign-in. */
export async function listMcpConnections(client: OctriClient, projectId: string): Promise<McpConnection[]> {
  const body = await client.request<{ connections: McpConnection[] }>(`/projects/${projectId}/mcp/connections`);
  return body.connections;
}

export function revokeMcpConnection(client: OctriClient, projectId: string, grantId: string): Promise<unknown> {
  return client.request(`/projects/${projectId}/mcp/connections/${encodeURIComponent(grantId)}`, { method: "DELETE" });
}

export function revokeAllMcpConnections(client: OctriClient, projectId: string): Promise<{ signedOut: number }> {
  return client.request(`/projects/${projectId}/mcp/connections`, { method: "DELETE" });
}

/** What Octri holds for the person asking, across every installation. */
export async function listOwnMcpConnections(client: OctriClient, projectId: string): Promise<McpOwnConnection[]> {
  const body = await client.request<{ connections: McpOwnConnection[] }>(`/projects/${projectId}/mcp/my-connections`);
  return body.connections;
}

export function removeOwnMcpConnection(client: OctriClient, projectId: string, grantId: string): Promise<unknown> {
  return client.request(`/projects/${projectId}/mcp/my-connections/${encodeURIComponent(grantId)}`, { method: "DELETE" });
}

// ─── MCP audit log, change notices, outages ───────────────────────────────────
// Mirrors McpAuditEntry (sdk/mcp-limits.ts), McpToolReleasesResponse
// (sdk/mcp-changes.ts) and McpOutageOverview (sdk/mcp-policy.ts).

export const MCP_AUDIT_OUTCOMES = ["ok", "error", "declined", "blocked", "limited"] as const;
export const MCP_AUDIT_SOURCES = ["hosted", "installation", "self_hosted"] as const;

export interface McpAuditFilters {
  tool?: string | undefined;
  outcome?: (typeof MCP_AUDIT_OUTCOMES)[number] | undefined;
  source?: (typeof MCP_AUDIT_SOURCES)[number] | undefined;
  who?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface McpAuditEntry {
  id: string;
  at: string;
  tool: string;
  slug?: string;
  chain?: string;
  group?: string;
  source: (typeof MCP_AUDIT_SOURCES)[number];
  installation?: string;
  identity?: string;
  session?: string;
  client?: string;
  method: string;
  path: string;
  approval: string;
  outcome: (typeof MCP_AUDIT_OUTCOMES)[number];
  status?: number;
  durationMs?: number;
  arguments?: string;
}

export interface McpAuditPage {
  entries: McpAuditEntry[];
  nextCursor: string | null;
  retentionDays: number;
}

export function getMcpAudit(client: OctriClient, projectId: string, filters: McpAuditFilters): Promise<McpAuditPage> {
  return client.request(`/projects/${projectId}/mcp/audit`, { query: { ...filters } });
}

/** Every entry the filters match, up to the API's cap, as CSV or JSON text. */
export function exportMcpAudit(
  client: OctriClient,
  projectId: string,
  format: "csv" | "json",
  filters: Omit<McpAuditFilters, "cursor" | "limit">,
): Promise<{ bytes: Buffer; filename: string | undefined }> {
  const query = new URLSearchParams({ format });
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value === "string" && value !== "") query.set(key, value);
  }
  return downloadBytes(client, `/projects/${projectId}/mcp/audit/export?${query.toString()}`);
}

export interface McpToolChange {
  slug: string;
  kind?: "chain";
  name: string;
  status: "added" | "removed" | "renamed" | "changed" | "regrouped";
  previousName?: string;
  breaking: boolean;
  params?: {
    added?: { name: string; required: boolean; type?: string }[];
    removed?: string[];
    changed?: { name: string; change: string; breaking: boolean }[];
  };
  description?: true;
  joined?: string[];
  left?: string[];
}

export interface McpToolReleases {
  /** Whether agents are told what changed (the published setting). */
  enabled: boolean;
  releases: { release: number; at: string; apiVersion?: string; changes: McpToolChange[] }[];
}

export function getMcpChanges(client: OctriClient, projectId: string): Promise<McpToolReleases> {
  return client.request(`/projects/${projectId}/mcp/changes`);
}

export interface McpEndpointStatus {
  state: "down" | "degraded";
  since: string | null;
  checkedAt: string;
  nextCheckAt: string;
  staleAt: string;
  statusCode: number | null;
  reason: "status" | "timeout" | "unreachable" | "latency";
}

export interface McpOutageOverview {
  enabled: boolean;
  connected: boolean;
  available: boolean;
  monitoredTools: number;
  totalTools: number;
  apiDown: McpEndpointStatus | null;
  failing: { tool: string; slug: string; status: McpEndpointStatus }[];
}

export function getMcpOutages(client: OctriClient, projectId: string): Promise<McpOutageOverview> {
  return client.request(`/projects/${projectId}/mcp/outages`);
}

/** Dismissing a finding changes only the score, never what an agent sees. */
export function setMcpQualityIgnored(
  client: OctriClient,
  projectId: string,
  key: string,
  ignored: boolean,
): Promise<{ report: McpQualityReport; ignored: string[] }> {
  return client.request(`/projects/${projectId}/mcp/quality/ignore`, { method: "POST", body: { key, ignored } });
}

export type McpDeployTarget = "bundle" | "docker" | "worker";

/** The MCP Bundle (.mcpb, `?group=` for one tool group), or a self-hosting Docker or Worker project. */
export function downloadMcpDeployArtifact(
  client: OctriClient,
  projectId: string,
  target: McpDeployTarget,
  group?: string,
): Promise<{ bytes: Buffer; filename: string | undefined }> {
  const query = target === "bundle" && group !== undefined ? `?group=${encodeURIComponent(group)}` : "";
  return downloadBytes(client, `/projects/${projectId}/mcp/package/${target}${query}`);
}

// ─── Status page: incidents and announcements ─────────────────────────────────
// Mirrors MonitoringIncident and MonitoringAnnouncement in @octri/shared
// (monitoring/types.ts). The content lives on the project and is public at once.

export const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export const INCIDENT_IMPACTS = ["minor", "major", "critical", "maintenance"] as const;
export const ANNOUNCEMENT_LEVELS = ["info", "success", "warning", "critical"] as const;

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export type IncidentImpact = (typeof INCIDENT_IMPACTS)[number];
export type AnnouncementLevel = (typeof ANNOUNCEMENT_LEVELS)[number];

export interface StatusIncident {
  id: string;
  title: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  affectedCheckIds: string[];
  startedAt: string;
  resolvedAt: string | null;
  updates: { id: string; status: IncidentStatus; body: string; createdAt: string; author?: string }[];
  createdAt: string;
  updatedAt: string;
}

export interface StatusAnnouncement {
  id: string;
  title: string;
  body?: string;
  level: AnnouncementLevel;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const statusPagePath = (projectId: string, suffix: string): string => monitoringPath(projectId, `/status-page${suffix}`);

export async function listIncidents(client: OctriClient, projectId: string): Promise<StatusIncident[]> {
  const body = await client.request<{ items: StatusIncident[] }>(statusPagePath(projectId, "/incidents"));
  return body.items;
}

export function createIncident(
  client: OctriClient,
  projectId: string,
  input: { title: string; body: string; status?: IncidentStatus; impact?: IncidentImpact; affectedCheckIds?: string[] },
): Promise<StatusIncident> {
  return client.request(statusPagePath(projectId, "/incidents"), { method: "POST", body: input });
}

export function updateIncident(
  client: OctriClient,
  projectId: string,
  incidentId: string,
  change: { title?: string; impact?: IncidentImpact; affectedCheckIds?: string[] },
): Promise<StatusIncident> {
  return client.request(statusPagePath(projectId, `/incidents/${encodeURIComponent(incidentId)}`), { method: "PATCH", body: change });
}

/** A timeline entry; its status becomes the incident's, and `resolved` closes it. */
export function addIncidentUpdate(
  client: OctriClient,
  projectId: string,
  incidentId: string,
  update: { body: string; status?: IncidentStatus },
): Promise<StatusIncident> {
  return client.request(statusPagePath(projectId, `/incidents/${encodeURIComponent(incidentId)}/updates`), {
    method: "POST",
    body: update,
  });
}

export function deleteIncident(client: OctriClient, projectId: string, incidentId: string): Promise<{ deleted: boolean }> {
  return client.request(statusPagePath(projectId, `/incidents/${encodeURIComponent(incidentId)}`), { method: "DELETE" });
}

export async function listAnnouncements(client: OctriClient, projectId: string): Promise<StatusAnnouncement[]> {
  const body = await client.request<{ items: StatusAnnouncement[] }>(statusPagePath(projectId, "/announcements"));
  return body.items;
}

export interface AnnouncementInput {
  title?: string;
  body?: string;
  level?: AnnouncementLevel;
  startsAt?: string | null;
  endsAt?: string | null;
}

export function createAnnouncement(
  client: OctriClient,
  projectId: string,
  input: AnnouncementInput & { title: string },
): Promise<StatusAnnouncement> {
  return client.request(statusPagePath(projectId, "/announcements"), { method: "POST", body: input });
}

export function updateAnnouncement(
  client: OctriClient,
  projectId: string,
  announcementId: string,
  change: AnnouncementInput,
): Promise<StatusAnnouncement> {
  return client.request(statusPagePath(projectId, `/announcements/${encodeURIComponent(announcementId)}`), {
    method: "PATCH",
    body: change,
  });
}

export function deleteAnnouncement(client: OctriClient, projectId: string, announcementId: string): Promise<{ deleted: boolean }> {
  return client.request(statusPagePath(projectId, `/announcements/${encodeURIComponent(announcementId)}`), { method: "DELETE" });
}

// ─── SLOs ─────────────────────────────────────────────────────────────────────
// There is no list route: targets come back on `/performance`, evaluated
// against the window, as each transaction's `slo`.

export function setSlo(
  client: OctriClient,
  projectId: string,
  slo: { transaction: string; maxP95Ms?: number; maxErrorRate?: number },
): Promise<unknown> {
  return client.request(monitoringPath(projectId, "/slos"), { method: "PUT", body: slo });
}

export function deleteSlo(client: OctriClient, projectId: string, transaction: string): Promise<unknown> {
  return client.request(monitoringPath(projectId, "/slos"), { method: "DELETE", query: { transaction } });
}

// ─── Docs release history ─────────────────────────────────────────────────────
// Read only here: the API Studio claims a version before it promotes any page,
// so a release made outside its Publish would record pages that never shipped.

export interface DocsRelease {
  id: string;
  version: string;
  changelog: string;
  items: { kind: string; title: string; detail: string }[];
  publishedAt: string;
  publishedByName: string;
}

export interface DocsReleasePage {
  releases: DocsRelease[];
  latest: DocsRelease | null;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export function listDocsReleases(
  client: OctriClient,
  projectId: string,
  page: number,
  limit: number,
): Promise<DocsReleasePage> {
  return client.request(`/projects/${projectId}/docs/releases`, { query: { page, limit } });
}

// ─── Docs translations (spec 11.4) ───────────────────────────────────────────

/** What a translation run covers: untranslated text, stale text, or the whole language. */
export type TranslationScope = "missing" | "stale" | "language";

export interface TranslationEstimate {
  locale: string;
  sources: number;
  segments: { total: number; model: number; memory: number; verbatim: number; waitingForPerson: number };
  words: number;
  credits: number;
  affordable: boolean;
  /** The org's credits right now; absent from an API older than this CLI. */
  balance?: number;
}

export interface TranslationJob {
  id: string;
  locale: string;
  scope: string;
  publish: boolean;
  state: "queued" | "running" | "complete" | "paused" | "cancelled" | "failed";
  message: string | null;
  estimate: TranslationEstimate;
  progress: { totalSegments: number; doneSegments: number };
}

export interface TranslationRunBody {
  locale: string;
  scope: TranslationScope;
  publish?: boolean;
}

export async function estimateTranslation(
  client: OctriClient,
  projectId: string,
  body: TranslationRunBody,
): Promise<TranslationEstimate> {
  const result = await client.request<{ estimate: TranslationEstimate }>(
    `/projects/${projectId}/translations/estimate`,
    { method: "POST", body },
  );
  return result.estimate;
}

/**
 * Whether a run would do nothing. Text from translation memory, or kept as
 * written (code only), costs nothing but is still written by the run, so a
 * run with no model text is not "nothing": only one with no segments at all.
 */
export function nothingToTranslate(estimate: TranslationEstimate): boolean {
  return estimate.segments.total === 0;
}

/**
 * Why a run can't start for lack of credits, or null when it can. A run the
 * org can't afford would start and pause at once, so it is refused instead.
 */
export function unaffordableRun(estimate: TranslationEstimate): string | null {
  if (estimate.affordable) return null;
  const has = estimate.balance !== undefined ? `, and the organisation has ${estimate.balance}` : ", more than the organisation has";
  return `Not enough AI credits: this run needs about ${estimate.credits} credits${has}. Top up under Settings, Billing, then run it again.`;
}

/** Starts a run; `job` is null when nothing needs translating. */
export function startTranslation(
  client: OctriClient,
  projectId: string,
  body: TranslationRunBody,
): Promise<{ job: TranslationJob | null; created?: boolean }> {
  return client.request(`/projects/${projectId}/translations/jobs`, { method: "POST", body });
}

export interface TranslationCoverageCell {
  total: number;
  translated: number;
  stale: number;
  reviewed: number;
  hasUnpublishedChanges: boolean;
}

export interface TranslationCoverage {
  sourceLocale: string;
  locales: { code: string; status: "draft" | "live"; readOnly: { code: string; message: string } | null }[];
  rows: { kind: string; sourceId: string | null; label: string; cells: Record<string, TranslationCoverageCell> }[];
}

export async function translationCoverage(
  client: OctriClient,
  projectId: string,
  locale?: string,
): Promise<TranslationCoverage> {
  const result = await client.request<{ coverage: TranslationCoverage }>(
    `/projects/${projectId}/translations/coverage`,
    locale !== undefined ? { query: { locale } } : {},
  );
  return result.coverage;
}

/** One language's totals across every row of the coverage grid. */
export interface LanguageCoverage {
  code: string;
  status: "draft" | "live";
  readOnly: string | null;
  total: number;
  translated: number;
  stale: number;
  reviewed: number;
  unpublished: number;
  /**
   * Items with no translation in this language yet. The grid has no cell for
   * them, so `total` counts only items started: a language one page into a
   * hundred reads as done without this.
   */
  notStarted: number;
}

/**
 * Whether `row` is an item `code` hasn't started. Site settings no language
 * has a cell for are left out: usually the site has no text to translate.
 */
export function notStartedIn(row: TranslationCoverage["rows"][number], code: string): boolean {
  if (row.cells[code] !== undefined) return false;
  return !(row.kind === "site" && Object.keys(row.cells).length === 0);
}

export function summariseCoverage(coverage: TranslationCoverage): LanguageCoverage[] {
  return coverage.locales.map((locale) => {
    const sum: LanguageCoverage = {
      code: locale.code,
      status: locale.status,
      readOnly: locale.readOnly?.message ?? null,
      total: 0,
      translated: 0,
      stale: 0,
      reviewed: 0,
      unpublished: 0,
      notStarted: 0,
    };
    for (const row of coverage.rows) {
      if (notStartedIn(row, locale.code)) sum.notStarted += 1;
      const cell = row.cells[locale.code];
      if (cell === undefined) continue;
      sum.total += cell.total;
      sum.translated += cell.translated;
      sum.stale += cell.stale;
      sum.reviewed += cell.reviewed;
      if (cell.hasUnpublishedChanges) sum.unpublished += 1;
    }
    return sum;
  });
}

// ─── MCP publish history and rollback ───────────────────────────────────────

export interface McpListDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export interface McpSnapshotDiff {
  tools: McpListDiff;
  prompts: McpListDiff;
  resources: McpListDiff;
  settings: string[];
}

export interface McpSourcesChanged {
  sdkRelease: boolean;
  docs: boolean;
  signIn: boolean;
}

export interface McpHistoryEntry {
  seq: number;
  at: string;
  by: string | null;
  trigger: "publish" | "rollback" | "baseline";
  restoredFrom?: number;
  revision: number;
  counts: { tools: number; prompts: number; resources: number };
  diff: McpSnapshotDiff | null;
  sourcesChanged: McpSourcesChanged | null;
  current: boolean;
}

export interface McpHistory {
  entries: McpHistoryEntry[];
  revision: number;
  hasMore: boolean;
  keep: { publishes: number; days: number };
}

export interface McpRollbackPreview {
  seq: number;
  revision: number;
  fromLive: McpSnapshotDiff;
  fromSnapshot: McpSnapshotDiff;
  sourcesChanged: McpSourcesChanged;
  republish: { npm: boolean; pypi: boolean };
}

export interface McpRollbackResult {
  seq: number;
  restoredFrom: number;
  revision: number;
  tools: number;
  sourcesChanged: McpSourcesChanged;
  fromSnapshot: McpSnapshotDiff;
  packages: { registry: "npm" | "pypi"; status: "publishing" | "failed"; version?: string; error?: string }[];
}

export const MCP_SNAPSHOT_TARGETS = ["npm", "pypi", "docker", "worker", "plugin"] as const;
export type McpSnapshotTarget = (typeof MCP_SNAPSHOT_TARGETS)[number];

export interface McpSnapshotArtifact {
  target: McpSnapshotTarget;
  fileName: string;
  size: number;
  sha256: string;
}

export function getMcpHistory(client: OctriClient, projectId: string, options: { limit?: number; before?: number } = {}): Promise<McpHistory> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.before !== undefined) query.set("before", String(options.before));
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return client.request(`/projects/${projectId}/mcp/history${suffix}`);
}

export function previewMcpRollback(client: OctriClient, projectId: string, seq: number): Promise<McpRollbackPreview> {
  return client.request(`/projects/${projectId}/mcp/history/${seq}/preview`);
}

export function rollbackMcp(
  client: OctriClient,
  projectId: string,
  seq: number,
  input: { revision: number; republish?: { npm?: boolean; pypi?: boolean } },
): Promise<McpRollbackResult> {
  return client.request(`/projects/${projectId}/mcp/history/${seq}/rollback`, { method: "POST", body: input });
}

export function getMcpSnapshotArtifacts(client: OctriClient, projectId: string, seq: number): Promise<{ seq: number; artifacts: McpSnapshotArtifact[] }> {
  return client.request(`/projects/${projectId}/mcp/history/${seq}/artifacts`);
}

export function downloadMcpSnapshotArtifact(client: OctriClient, projectId: string, seq: number, target: McpSnapshotTarget) {
  return downloadBytes(client, `/projects/${projectId}/mcp/history/${seq}/artifacts/${target}`);
}
