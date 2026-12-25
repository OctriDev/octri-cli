/**
 * The `octri` router: parse, route, render.
 *
 * Global flags are applied before anything runs so `--json` suppresses even the
 * banner, and every error funnels through one handler that knows how to turn an
 * API failure into an actionable sentence.
 *
 * `run` takes argv rather than reading `process.argv` so anything embedding the
 * CLI can drive it without touching process state.
 */

import { flagBool, flagString, parse } from "./args.js";
import { ApiError, NotAuthenticatedError } from "./client.js";
import * as auth from "./commands/auth.js";
import * as components from "./commands/components.js";
import * as configCmd from "./commands/config.js";
import * as docs from "./commands/docs.js";
import * as docsSettings from "./commands/docs-settings.js";
import * as endpoints from "./commands/endpoints.js";
import * as lab from "./commands/lab.js";
import * as github from "./commands/github.js";
import * as jobs from "./commands/jobs.js";
import * as keys from "./commands/keys.js";
import * as mcp from "./commands/mcp.js";
import * as mcpHistory from "./commands/mcp-history.js";
import * as mcpHosted from "./commands/mcp-hosted.js";
import * as monitoring from "./commands/monitoring.js";
import * as monitoringStatus from "./commands/monitoring-status.js";
import * as orgs from "./commands/orgs.js";
import * as projects from "./commands/projects.js";
import * as sdk from "./commands/sdk.js";
import * as specs from "./commands/specs.js";
import * as translations from "./commands/translations.js";
import * as webhooks from "./commands/webhooks.js";
import { createContext, type Context } from "./context.js";
import { printHelp } from "./help.js";
import { cursor, dim } from "./ui/ansi.js";
import { write, configureOutput, fail, line, note } from "./ui/output.js";
import { NonInteractiveError } from "./ui/prompt.js";
import { CLI_VERSION } from "./version.js";

type Handler = (ctx: Context) => void | Promise<void>;

/**
 * Command table, keyed by `"<group> <verb>"`. A group's default verb is listed
 * under the bare group name so `octri projects` behaves like `octri projects list`.
 */
export const ROUTES: Record<string, Handler> = {
  // auth
  auth: auth.authWhoami,
  "auth login": auth.authLogin,
  "auth logout": auth.authLogout,
  "auth whoami": auth.authWhoami,
  "auth token": (ctx) => auth.authToken(ctx),
  "auth profiles": () => auth.authProfiles(),

  // config
  config: configCmd.configList,
  "config list": configCmd.configList,
  "config set": (ctx) => configCmd.configSet(ctx.args),
  "config use": (ctx) => configCmd.configUse(ctx.args),
  "config path": () => configCmd.configPathCommand(),

  // projects
  projects: projects.projectsList,
  "projects list": projects.projectsList,
  "projects show": projects.projectsShow,
  "projects create": projects.projectsCreate,
  "projects use": projects.projectsUse,
  "projects current": projects.projectsCurrent,

  // specs
  specs: specs.specsList,
  "specs list": specs.specsList,
  "specs push": specs.specsPush,
  "specs import": specs.specsImport,
  "specs status": specs.specsStatus,
  "specs delete": specs.specsDelete,

  // sdk
  sdk: sdk.sdkBuilds,
  "sdk languages": sdk.sdkLanguages,
  "sdk operations": sdk.sdkOperations,
  "sdk validate": sdk.sdkValidate,
  "sdk audit": sdk.sdkAudit,
  "sdk preview": sdk.sdkPreview,
  "sdk build": sdk.sdkBuild,
  "sdk builds": sdk.sdkBuilds,
  "sdk watch": sdk.sdkWatch,
  "sdk artifacts": sdk.sdkArtifacts,
  "sdk download": sdk.sdkDownload,
  "sdk retry": sdk.sdkRetry,
  "sdk publish": sdk.sdkPublish,
  "sdk repos": sdk.sdkRepos,
  "sdk stats": sdk.sdkStats,

  // lab
  lab: lab.labRuns,
  "lab run": lab.labRun,
  "lab runs": (ctx) => lab.labRuns(ctx),
  "lab pull": lab.labPull,
  "lab files": (ctx) => lab.labFiles(ctx),
  "lab cat": (ctx) => lab.labCat(ctx),
  "lab diff": (ctx) => lab.labDiff(ctx),

  // orgs & access
  orgs: orgs.orgsList,
  "orgs list": orgs.orgsList,
  "orgs show": orgs.orgsShow,
  "orgs usage": orgs.orgsUsage,
  "orgs switch": orgs.orgsSwitch,
  "orgs billing": orgs.orgsBilling,
  "orgs invoices": orgs.orgsInvoices,
  keys: keys.keysList,
  "keys list": keys.keysList,
  "keys create": keys.keysCreate,
  "keys revoke": keys.keysRevoke,

  // github spec sync
  github: github.githubStatus,
  "github status": github.githubStatus,
  "github connect": github.githubConnect,
  "github disconnect": github.githubDisconnect,
  "github sync": github.githubSync,
  "github auto-sync": github.githubAutoSync,
  "github app": github.githubApp,

  // jobs
  jobs: jobs.jobsList,
  "jobs list": jobs.jobsList,
  "jobs show": jobs.jobsShow,

  // monitoring
  monitoring: monitoring.monitoringSummary,
  "monitoring status": monitoring.monitoringStatus,
  "monitoring enable": monitoring.monitoringEnable,
  "monitoring disable": monitoring.monitoringDisable,
  "monitoring config": monitoring.monitoringConfig,
  "monitoring summary": monitoring.monitoringSummary,
  "monitoring issues": monitoring.monitoringIssues,
  "monitoring issue": monitoring.monitoringIssue,
  "monitoring resolve": monitoring.monitoringResolve,
  "monitoring ignore": monitoring.monitoringIgnore,
  "monitoring reopen": monitoring.monitoringReopen,
  "monitoring comment": monitoring.monitoringComment,
  "monitoring logs": monitoring.monitoringLogs,
  "monitoring traces": monitoring.monitoringTraces,
  "monitoring performance": monitoring.monitoringPerformance,
  "monitoring releases": monitoring.monitoringReleases,
  "monitoring test-event": monitoring.monitoringTestEvent,

  // docs / mcp
  docs: docs.docsPages,
  "docs pages": docs.docsPages,
  "docs show": docs.docsShow,
  "docs changelog": docs.docsChangelog,
  "docs releases": docs.docsReleases,
  "docs translate": translations.docsTranslate,
  "mcp tools": docs.mcpTools,
  "mcp usage": mcp.mcpUsage,
  "mcp calls": mcp.mcpCalls,
  "mcp workflows": mcp.mcpWorkflows,
  "mcp plugin": mcp.mcpPlugin,
  "mcp test": mcp.mcpTest,
  "mcp changes": mcpHosted.mcpChanges,
  "mcp outages": mcpHosted.mcpOutages,
  "mcp history": mcpHistory.mcpHistory,
  "mcp rollback": mcpHistory.mcpRollback,

  // webhooks
  webhooks: webhooks.webhooksList,
  "webhooks list": webhooks.webhooksList,
  "webhooks events": webhooks.webhooksEvents,
  "webhooks create": webhooks.webhooksCreate,
  "webhooks update": webhooks.webhooksUpdate,
  "webhooks delete": webhooks.webhooksDelete,
  "webhooks test": webhooks.webhooksTest,
  "webhooks deliveries": webhooks.webhooksDeliveries,
};

/**
 * Three-token commands (`<group> <verb> <action>`), dispatched before the main
 * table because `parse` only treats the first two tokens as the command path.
 *
 * A group's `default` is what a bare `octri sdk repos` runs; anything else must
 * name a known action, so a typo is an error instead of a silently wrong list.
 */
interface SubGroup {
  default: string;
  actions: Record<string, Handler>;
}

export const SUBROUTES: Record<string, SubGroup> = {
  "sdk settings": {
    default: "get",
    actions: { get: sdk.sdkSettingsGet, set: sdk.sdkSettingsSet },
  },
  "sdk repos": {
    default: "list",
    actions: { list: sdk.sdkRepos, init: sdk.sdkReposInit },
  },
  "sdk audit": {
    default: "report",
    actions: {
      report: sdk.sdkAudit,
      apply: sdk.sdkAuditApply,
      ignore: sdk.sdkAuditIgnore,
      source: sdk.sdkAuditSource,
    },
  },
  "sdk quickstart": {
    default: "list",
    actions: {
      list: sdk.sdkQuickstart,
      set: sdk.sdkQuickstartSet,
      unset: sdk.sdkQuickstartUnset,
    },
  },
  "specs convert": {
    default: "status",
    actions: {
      status: specs.specsConvertStatus,
      import: specs.specsConvertImport,
      report: specs.specsConvertReport,
    },
  },
  "github docs": {
    default: "status",
    actions: {
      status: github.githubDocs,
      pull: github.githubDocsPull,
      sync: github.githubDocsSync,
    },
  },
  "mcp permissions": {
    default: "list",
    actions: { list: mcp.mcpPermissions, set: mcp.mcpPermissionSet },
  },
  "mcp package": {
    default: "show",
    actions: {
      show: mcp.mcpPackage,
      download: mcp.mcpPackageDownload,
      publish: mcp.mcpPackagePublish,
    },
  },
  "mcp score": {
    default: "report",
    actions: { report: mcp.mcpScore, ignore: mcp.mcpScoreIgnore, restore: mcp.mcpScoreRestore },
  },
  "mcp domain": {
    default: "show",
    actions: {
      show: mcpHosted.mcpDomain,
      set: mcpHosted.mcpDomainSet,
      verify: mcpHosted.mcpDomainVerify,
      remove: mcpHosted.mcpDomainRemove,
    },
  },
  "mcp installations": {
    default: "list",
    actions: {
      list: mcpHosted.mcpInstallations,
      create: mcpHosted.mcpInstallationCreate,
      update: mcpHosted.mcpInstallationUpdate,
      credential: mcpHosted.mcpInstallationCredential,
      rotate: mcpHosted.mcpInstallationRotate,
      revoke: mcpHosted.mcpInstallationRevoke,
      connections: mcpHosted.mcpInstallationConnections,
    },
  },
  "mcp connections": {
    default: "list",
    actions: {
      list: mcpHosted.mcpConnections,
      revoke: mcpHosted.mcpConnectionRevoke,
      mine: mcpHosted.mcpConnectionsMine,
      forget: mcpHosted.mcpConnectionForget,
    },
  },
  "mcp audit": {
    default: "list",
    actions: { list: mcpHosted.mcpAudit, export: mcpHosted.mcpAuditExport },
  },
  "monitoring incidents": {
    default: "list",
    actions: {
      list: monitoringStatus.monitoringIncidents,
      show: monitoringStatus.monitoringIncidentShow,
      create: monitoringStatus.monitoringIncidentCreate,
      post: monitoringStatus.monitoringIncidentPost,
      resolve: monitoringStatus.monitoringIncidentResolve,
      update: monitoringStatus.monitoringIncidentUpdate,
      delete: monitoringStatus.monitoringIncidentDelete,
    },
  },
  "monitoring announcements": {
    default: "list",
    actions: {
      list: monitoringStatus.monitoringAnnouncements,
      create: monitoringStatus.monitoringAnnouncementCreate,
      update: monitoringStatus.monitoringAnnouncementUpdate,
      delete: monitoringStatus.monitoringAnnouncementDelete,
    },
  },
  "monitoring slos": {
    default: "list",
    actions: {
      list: monitoringStatus.monitoringSlos,
      set: monitoringStatus.monitoringSloSet,
      delete: monitoringStatus.monitoringSloDelete,
    },
  },
  "monitoring sourcemaps": {
    default: "list",
    actions: {
      list: monitoring.monitoringSourcemapsList,
      upload: monitoring.monitoringSourcemapsUpload,
    },
  },
  "monitoring sources": {
    default: "list",
    actions: {
      list: monitoring.monitoringSourcesList,
      upload: monitoring.monitoringSourcesUpload,
    },
  },
  "monitoring alerts": {
    default: "list",
    actions: {
      list: monitoring.monitoringAlerts,
      create: monitoring.monitoringAlertCreate,
      delete: monitoring.monitoringAlertDelete,
      evaluate: monitoring.monitoringAlertEvaluate,
    },
  },
  "monitoring checks": {
    default: "list",
    actions: {
      list: monitoring.monitoringChecks,
      run: monitoring.monitoringCheckRun,
      generate: monitoring.monitoringCheckGenerate,
    },
  },
  "orgs members": {
    default: "list",
    actions: {
      list: orgs.orgMembers,
      role: orgs.orgMemberRole,
      remove: orgs.orgMemberRemove,
    },
  },
  "orgs invites": {
    default: "list",
    actions: {
      list: orgs.orgInvites,
      create: orgs.orgInviteCreate,
      resend: orgs.orgInviteResend,
      revoke: orgs.orgInviteRevoke,
    },
  },
  "docs pages": {
    default: "list",
    actions: {
      list: docs.docsPages,
      generate: docs.docsGenerate,
      regenerate: docs.docsRegenerate,
      publish: docs.docsPublishDraft,
      title: docs.docsSetTitle,
    },
  },
  "docs translations": {
    default: "status",
    actions: { status: translations.docsTranslationsStatus },
  },
  "docs nav": {
    default: "show",
    actions: { show: docs.docsNav, set: docs.docsNavSet, publish: docs.docsNavPublish },
  },
  "docs theme": {
    default: "show",
    actions: { show: docsSettings.docsTheme, set: docsSettings.docsThemeSet },
  },
  "docs seo": {
    default: "show",
    actions: { show: docsSettings.docsSeo, set: docsSettings.docsSeoSet },
  },
  "docs socials": {
    default: "show",
    actions: { show: docsSettings.docsSocials, set: docsSettings.docsSocialsSet },
  },
  "docs feedback": {
    default: "show",
    actions: {
      show: docsSettings.docsFeedback,
      on: docsSettings.docsFeedbackOn,
      off: docsSettings.docsFeedbackOff,
      set: docsSettings.docsFeedbackSet,
    },
  },
  "docs playground": {
    default: "show",
    actions: { show: docsSettings.docsPlayground, set: docsSettings.docsPlaygroundSet },
  },
  "docs custom-code": {
    default: "show",
    actions: { show: docsSettings.docsCustomCode, set: docsSettings.docsCustomCodeSet },
  },
  "docs guides": {
    default: "list",
    actions: {
      list: docs.docsGuides,
      show: docs.docsGuideShow,
      publish: docs.docsGuidePublish,
    },
  },
  "docs domain": {
    default: "show",
    actions: {
      show: docs.docsDomain,
      set: docs.docsDomainSet,
      verify: docs.docsDomainVerify,
      remove: docs.docsDomainRemove,
    },
  },
  "docs versions": {
    default: "list",
    actions: {
      list: docs.docsVersions,
      publish: docs.docsVersionPublish,
      unpublish: docs.docsVersionUnpublish,
      label: docs.docsVersionLabel,
      default: docs.docsVersionDefault,
    },
  },
  "docs redirects": {
    default: "list",
    actions: {
      list: docs.docsRedirects,
      add: docs.docsRedirectAdd,
      remove: docs.docsRedirectRemove,
    },
  },
  "docs home": {
    default: "show",
    actions: {
      show: docs.docsHome,
      set: docs.docsHomeSet,
      clear: docs.docsHomeClear,
    },
  },
  "docs buttons": {
    default: "list",
    actions: {
      list: docs.docsButtons,
      add: docs.docsButtonAdd,
      remove: docs.docsButtonRemove,
    },
  },
  "docs components": {
    default: "list",
    actions: {
      list: components.componentsList,
      show: components.componentsShow,
      push: components.componentsPush,
      remove: components.componentsRemove,
      "built-in": components.componentsBuiltIn,
    },
  },
  "docs endpoints": {
    default: "list",
    actions: {
      list: endpoints.endpointsList,
      add: endpoints.endpointsAdd,
      remove: endpoints.endpointsRemove,
      edit: endpoints.endpointsEdit,
      discard: endpoints.endpointsDiscard,
      publish: endpoints.endpointsPublish,
    },
  },
};

async function routeSub(ctx: Context): Promise<boolean> {
  const [group, verb] = ctx.args.command;
  if (group === undefined) return false;

  if (verb === undefined) return false;
  const sub = SUBROUTES[`${group} ${verb}`];
  if (sub === undefined) return false;

  const requested = ctx.args.positionals[0];
  const action = requested ?? sub.default;
  const handler = sub.actions[action];

  if (handler === undefined) {
    throw new Error(
      `Usage: octri ${group} ${verb} <${Object.keys(sub.actions).join("|")}>`,
    );
  }
  if (requested !== undefined) ctx.args.positionals.shift();

  await handler(ctx);
  return true;
}

export async function run(argv: readonly string[]): Promise<void> {
  const args = parse(argv);

  configureOutput({
    json: flagBool(args, "json"),
    quiet: flagBool(args, "quiet"),
    plain: flagBool(args, "plain"),
  });

  if (flagBool(args, "version")) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return;
  }

  const [group, verb] = args.command;

  if (group === undefined || flagBool(args, "help") || group === "help") {
    // `octri help sdk` and `octri sdk --help` should both land on one group;
    // a bare `octri --help` has no topic and prints everything.
    printHelp(group === "help" ? (verb ?? args.positionals[0]) : group);
    return;
  }

  // `mcp serve` never builds a terminal context: stdout belongs to the protocol.
  if (group === "mcp" && verb === "serve") {
    const { serve } = await import("./mcp/server.js");
    const profile = flagString(args, "profile");
    const apiUrl = flagString(args, "api-url");
    const project = flagString(args, "project");
    await serve({
      ...(profile === undefined ? {} : { profile }),
      ...(apiUrl === undefined ? {} : { apiUrl }),
      ...(project === undefined ? {} : { project }),
      allowPublish: flagBool(args, "allow-publish"),
      allowDelete: flagBool(args, "allow-delete"),
      allowCredentials: flagBool(args, "allow-credentials"),
    });
    return;
  }

  const ctx = createContext(args);

  if (await routeSub(ctx)) return;

  const handler =
    ROUTES[verb === undefined ? group : `${group} ${verb}`] ?? ROUTES[group];

  if (handler === undefined) {
    fail(`Unknown command: ${[group, verb].filter(Boolean).join(" ")}`);
    note("Run `octri --help` for the full list.");
    process.exitCode = 1;
    return;
  }

  await handler(ctx);
}

// ─── Error handling ───────────────────────────────────────────────────────────

export function report(err: unknown): void {
  // Always restore the cursor, a spinner may have hidden it mid-flight.
  write(cursor.show);

  if (err instanceof NotAuthenticatedError) {
    fail(err.message);
    note("octri auth login");
    process.exitCode = 1;
    return;
  }

  if (err instanceof NonInteractiveError) {
    fail(err.message);
    process.exitCode = 1;
    return;
  }

  if (err instanceof ApiError) {
    fail(err.message);
    line(
      dim(
        `  ${err.code}${err.status > 0 ? ` · HTTP ${err.status}` : ""} · ${err.path}`,
      ),
    );
    if (err.status === 401 && err.code !== "SESSION_REQUIRED") note("octri auth login");
    if (err.status === 403) note("The plan or your role may not allow this.");
    if (err.code === "NETWORK") {
      note("Check the API is running: octri config list");
    }
    process.exitCode = 1;
    return;
  }

  fail((err as Error).message ?? String(err));
  if (process.env.OCTRI_DEBUG !== undefined) {
    line(dim(String((err as Error).stack ?? "")));
  }
  process.exitCode = 1;
}

