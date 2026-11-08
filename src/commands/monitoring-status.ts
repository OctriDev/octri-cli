/**
 * `octri monitoring incidents|announcements|slos …`: the public status page's
 * authoring surface, and the per-transaction targets `performance` checks.
 *
 * Status page content lives on the project and is public the moment it is
 * written, like the dashboard's Status page tab: there is no draft or Publish.
 */

import * as api from "../api.js";
import { flagBool, flagNumber, flagString } from "../args.js";
import { bold, dim, green, red, yellow } from "../ui/ansi.js";
import { emit, heading, keyValues, line, note, relativeTime, success, warn } from "../ui/output.js";
import { withSpinner } from "../ui/spinner.js";
import { table } from "../ui/table.js";

import { listFlag } from "./mcp-hosted.js";
import { ms, percent, range } from "./monitoring.js";

import type { Context } from "../context.js";

/** A flag's value when it is one of `allowed`; undefined when absent; an error otherwise. */
function oneOf<T extends string>(ctx: Context, flag: string, allowed: readonly T[]): T | undefined {
  const value = flagString(ctx.args, flag);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new Error(`--${flag} is one of ${allowed.join(", ")}.`);
  return value as T;
}

/** A number flag, refusing one given but unreadable (`--p95 fast`) instead of dropping it. */
function numberFlag(ctx: Context, flag: string): number | undefined {
  if (ctx.args.flags[flag] === undefined) return undefined;
  const value = flagNumber(ctx.args, flag);
  if (value === undefined) throw new Error(`--${flag} takes a number.`);
  return value;
}

/** The message for a write: `--message`, else the words after the id. */
function messageOf(ctx: Context, skip: number): string | undefined {
  const flagged = flagString(ctx.args, "message");
  if (flagged !== undefined) return flagged;
  const words = ctx.args.positionals.slice(skip).join(" ").trim();
  return words === "" ? undefined : words;
}

// ─── Incidents ────────────────────────────────────────────────────────────────

function incidentStatus(status: api.IncidentStatus): string {
  if (status === "resolved") return green(status);
  if (status === "monitoring") return yellow(status);
  return red(status);
}

function impactLabel(impact: api.IncidentImpact): string {
  if (impact === "critical" || impact === "major") return red(impact);
  if (impact === "maintenance") return dim(impact);
  return yellow(impact);
}

/** `octri monitoring incidents [--open]`: the status page's incidents, newest first. */
export async function monitoringIncidents(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const all = await withSpinner("Loading incidents", () => api.listIncidents(ctx.client, projectId));
  const incidents = flagBool(ctx.args, "open") ? all.filter((i) => i.status !== "resolved") : all;

  emit({ projectId, incidents }, () => {
    heading(`Status page incidents ${dim(`(${incidents.length})`)}`);
    table(
      incidents,
      [
        { header: "id", value: (i) => dim(i.id), flex: 4, minWidth: 12 },
        { header: "title", value: (i) => bold(i.title), flex: 1, minWidth: 20 },
        { header: "status", value: (i) => incidentStatus(i.status), flex: 5 },
        { header: "impact", value: (i) => impactLabel(i.impact), flex: 6 },
        { header: "started", value: (i) => relativeTime(i.startedAt), flex: 6 },
        { header: "updates", value: (i) => String(i.updates.length), align: "right", flex: 8 },
      ],
      { emptyMessage: "No incidents." },
    );
  });
}

/** `octri monitoring incidents show <id>`: one incident with its timeline. */
export async function monitoringIncidentShow(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri monitoring incidents show <id>");
  const incident = (await withSpinner("Loading incident", () => api.listIncidents(ctx.client, projectId))).find((i) => i.id === id);
  if (incident === undefined) throw new Error(`No incident ${id}. octri monitoring incidents lists them.`);

  emit({ projectId, incident }, () => {
    heading(incident.title);
    keyValues([
      ["status", incidentStatus(incident.status)],
      ["impact", impactLabel(incident.impact)],
      ["started", relativeTime(incident.startedAt)],
      ["resolved", incident.resolvedAt === null ? dim("not yet") : relativeTime(incident.resolvedAt)],
      ...(incident.affectedCheckIds.length === 0 ? [] : ([["checks", incident.affectedCheckIds.join(", ")]] as const)),
    ]);
    for (const update of [...incident.updates].reverse()) {
      line();
      line(`  ${incidentStatus(update.status)} ${dim(`${relativeTime(update.createdAt)}${update.author === undefined ? "" : ` · ${update.author}`}`)}`);
      line(`    ${update.body}`);
    }
  });
}

/**
 * `octri monitoring incidents create <title> --message <first update>
 *    [--status investigating] [--impact minor] [--checks id,id]`
 */
export async function monitoringIncidentCreate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const title = ctx.args.positionals.join(" ").trim();
  const body = flagString(ctx.args, "message");
  if (title === "" || body === undefined || body.trim() === "") {
    throw new Error('Usage: octri monitoring incidents create <title> --message "What readers see first" [--impact minor]');
  }
  const status = oneOf(ctx, "status", api.INCIDENT_STATUSES);
  const impact = oneOf(ctx, "impact", api.INCIDENT_IMPACTS);
  const checks = listFlag(ctx, "checks") ?? [];
  const incident = await withSpinner("Opening the incident", () =>
    api.createIncident(ctx.client, projectId, {
      title,
      body,
      ...(status === undefined ? {} : { status }),
      ...(impact === undefined ? {} : { impact }),
      ...(checks.length === 0 ? {} : { affectedCheckIds: checks }),
    }),
  );
  emit({ projectId, incident }, () => {
    success(`Incident ${bold(incident.title)} is on the status page ${dim(`(${incident.id})`)}`);
    note(`octri monitoring incidents post ${incident.id} --status identified --message "…"`);
  });
}

/** `octri monitoring incidents post <id> --message <text> [--status identified]`: add to the timeline. */
export async function monitoringIncidentPost(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  const body = messageOf(ctx, 1);
  if (id === undefined || body === undefined) {
    throw new Error('Usage: octri monitoring incidents post <id> --message "…" [--status investigating|identified|monitoring|resolved]');
  }
  const status = oneOf(ctx, "status", api.INCIDENT_STATUSES);
  const incident = await withSpinner("Posting the update", () =>
    api.addIncidentUpdate(ctx.client, projectId, id, { body, ...(status === undefined ? {} : { status }) }),
  );
  emit({ projectId, incident }, () => success(`Posted to ${bold(incident.title)}: now ${incidentStatus(incident.status)}`));
}

/** `octri monitoring incidents resolve <id> [--message "…"]`: the closing update. */
export async function monitoringIncidentResolve(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error('Usage: octri monitoring incidents resolve <id> [--message "…"]');
  const body = messageOf(ctx, 1) ?? "This incident has been resolved.";
  const incident = await withSpinner("Resolving", () =>
    api.addIncidentUpdate(ctx.client, projectId, id, { body, status: "resolved" }),
  );
  emit({ projectId, incident }, () => success(`${bold(incident.title)} is resolved.`));
}

/** `octri monitoring incidents update <id> [--title …] [--impact …] [--checks id,id]`: the header, not the timeline. */
export async function monitoringIncidentUpdate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri monitoring incidents update <id> [--title …] [--impact …] [--checks …]");
  const title = flagString(ctx.args, "title");
  const impact = oneOf(ctx, "impact", api.INCIDENT_IMPACTS);
  const checks = listFlag(ctx, "checks");
  const change = {
    ...(title === undefined ? {} : { title }),
    ...(impact === undefined ? {} : { impact }),
    ...(checks === undefined ? {} : { affectedCheckIds: checks }),
  };
  if (Object.keys(change).length === 0) {
    throw new Error("Nothing to change. Pass --title, --impact or --checks; octri monitoring incidents post adds to the timeline.");
  }
  const incident = await withSpinner("Updating the incident", () => api.updateIncident(ctx.client, projectId, id, change));
  emit({ projectId, incident }, () => success(`${bold(incident.title)} updated.`));
}

/** `octri monitoring incidents delete <id> --yes` */
export async function monitoringIncidentDelete(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri monitoring incidents delete <id> --yes");
  if (!flagBool(ctx.args, "yes")) {
    warn("Deleting removes the incident and its history from the status page. Resolve it to keep the record. Re-run with --yes.");
    return;
  }
  await withSpinner("Deleting the incident", () => api.deleteIncident(ctx.client, projectId, id));
  emit({ projectId, id, deleted: true }, () => success(`Incident ${id} deleted.`));
}

// ─── Announcements ────────────────────────────────────────────────────────────

function levelLabel(level: api.AnnouncementLevel): string {
  if (level === "critical") return red(level);
  if (level === "warning") return yellow(level);
  if (level === "success") return green(level);
  return level;
}

/** `--starts` / `--ends`: a date or datetime, or `none` to clear it. */
function windowEdge(ctx: Context, flag: string): string | null | undefined {
  const value = flagString(ctx.args, flag);
  if (value === undefined) return undefined;
  if (value === "none") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`--${flag} takes a date, e.g. 2026-11-20T09:00:00Z, or none.`);
  return date.toISOString();
}

function announcementFields(ctx: Context): api.AnnouncementInput {
  const body = flagString(ctx.args, "message");
  const level = oneOf(ctx, "level", api.ANNOUNCEMENT_LEVELS);
  const startsAt = windowEdge(ctx, "starts");
  const endsAt = windowEdge(ctx, "ends");
  return {
    ...(body === undefined ? {} : { body }),
    ...(level === undefined ? {} : { level }),
    ...(startsAt === undefined ? {} : { startsAt }),
    ...(endsAt === undefined ? {} : { endsAt }),
  };
}

/** `octri monitoring announcements`: banners on the status page, scheduled or showing. */
export async function monitoringAnnouncements(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const announcements = await withSpinner("Loading announcements", () => api.listAnnouncements(ctx.client, projectId));
  emit({ projectId, announcements }, () => {
    heading(`Status page announcements ${dim(`(${announcements.length})`)}`);
    table(
      announcements,
      [
        { header: "id", value: (a) => dim(a.id), flex: 4, minWidth: 12 },
        { header: "title", value: (a) => bold(a.title), flex: 1, minWidth: 20 },
        { header: "level", value: (a) => levelLabel(a.level), flex: 6 },
        { header: "from", value: (a) => (a.startsAt === null ? dim("now") : relativeTime(a.startsAt)), flex: 6 },
        { header: "until", value: (a) => (a.endsAt === null ? dim("removed") : relativeTime(a.endsAt)), flex: 6 },
      ],
      { emptyMessage: "No announcements." },
    );
  });
}

/** `octri monitoring announcements create <title> [--message …] [--level info] [--starts …] [--ends …]` */
export async function monitoringAnnouncementCreate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const title = ctx.args.positionals.join(" ").trim();
  if (title === "") throw new Error("Usage: octri monitoring announcements create <title> [--message …] [--level info|success|warning|critical]");
  const announcement = await withSpinner("Posting the announcement", () =>
    api.createAnnouncement(ctx.client, projectId, { title, ...announcementFields(ctx) }),
  );
  emit({ projectId, announcement }, () =>
    success(`Announcement ${bold(announcement.title)} is on the status page ${dim(`(${announcement.id})`)}`),
  );
}

/** `octri monitoring announcements update <id> [--title …] [--message …] [--level …] [--starts …|none] [--ends …|none]` */
export async function monitoringAnnouncementUpdate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri monitoring announcements update <id> [--title …] [--message …] [--level …]");
  const title = flagString(ctx.args, "title");
  const change = { ...(title === undefined ? {} : { title }), ...announcementFields(ctx) };
  if (Object.keys(change).length === 0) throw new Error("Nothing to change. Pass --title, --message, --level, --starts or --ends.");
  const announcement = await withSpinner("Updating the announcement", () =>
    api.updateAnnouncement(ctx.client, projectId, id, change),
  );
  emit({ projectId, announcement }, () => success(`${bold(announcement.title)} updated.`));
}

/** `octri monitoring announcements delete <id>`: takes the banner down. */
export async function monitoringAnnouncementDelete(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri monitoring announcements delete <id>");
  await withSpinner("Removing the announcement", () => api.deleteAnnouncement(ctx.client, projectId, id));
  emit({ projectId, id, deleted: true }, () => success(`Announcement ${id} removed.`));
}

// ─── SLOs ─────────────────────────────────────────────────────────────────────

/**
 * `octri monitoring slos [--range 24h] [--fail]`: every transaction with a
 * target, judged on the window. `--fail` exits 1 on any breach, for CI.
 */
export async function monitoringSlos(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const window = range(ctx);
  const { transactions } = await withSpinner("Loading SLOs", () =>
    api.monitoringPerformance(ctx.client, projectId, window, api.PERFORMANCE_MAX_TRANSACTIONS),
  );
  const slos = transactions.filter((t) => t.slo !== undefined);
  const breached = slos.filter((t) => t.slo?.latencyBreach === true || t.slo?.errorBreach === true);

  emit({ projectId, range: window, slos, breached: breached.length }, () => {
    heading(`SLOs ${dim(`· last ${window}`)} ${breached.length > 0 ? red(`${breached.length} breached`) : ""}`);
    table(
      slos,
      [
        { header: "transaction", value: (t) => bold(t.transaction), flex: 1, minWidth: 24 },
        {
          header: "p95 / target",
          value: (t) => `${t.slo?.latencyBreach === true ? red(ms(t.p95)) : ms(t.p95)} ${dim(`/ ${ms(t.slo?.maxP95Ms)}`)}`,
          flex: 5,
        },
        {
          header: "errors / target",
          value: (t) =>
            `${t.slo?.errorBreach === true ? red(percent(t.errorRate)) : percent(t.errorRate)} ${dim(`/ ${t.slo?.maxErrorRate == null ? "-" : percent(t.slo.maxErrorRate)}`)}`,
          flex: 5,
        },
        {
          header: "budget",
          value: (t) => {
            const burn = t.slo?.budgetBurn;
            if (burn === null || burn === undefined) return dim("-");
            const text = `${Math.round(burn * 100)}% spent`;
            return burn > 1 ? red(text) : burn > 0.75 ? yellow(text) : text;
          },
          flex: 6,
        },
      ],
      {
        emptyMessage: "No SLOs, or no traffic on their transactions in this window. octri monitoring slos set <transaction> --p95 300",
      },
    );
    // Targets ride on the transaction stats, so one with no traffic in the
    // window, or past the busiest few hundred, has no row to appear on.
    note(`A target shows once its transaction has traffic in the window, among the ${api.PERFORMANCE_MAX_TRANSACTIONS} busiest.`);
  });

  if (breached.length > 0 && flagBool(ctx.args, "fail")) process.exitCode = 1;
}

/** `octri monitoring slos set <transaction> [--p95 <ms>] [--error-rate <percent>]`: add or replace a target. */
export async function monitoringSloSet(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const transaction = ctx.args.positionals.join(" ").trim();
  const p95 = numberFlag(ctx, "p95");
  const errorPercent = numberFlag(ctx, "error-rate");
  if (transaction === "" || (p95 === undefined && errorPercent === undefined)) {
    throw new Error('Usage: octri monitoring slos set "<transaction>" --p95 <ms> and/or --error-rate <percent, e.g. 1>');
  }
  if (p95 !== undefined && p95 < 1) throw new Error("--p95 is at least 1 ms.");
  if (errorPercent !== undefined && (errorPercent < 0 || errorPercent > 100)) throw new Error("--error-rate is a percent from 0 to 100.");
  const slo = {
    transaction,
    ...(p95 === undefined ? {} : { maxP95Ms: p95 }),
    ...(errorPercent === undefined ? {} : { maxErrorRate: errorPercent / 100 }),
  };
  await withSpinner(`Setting the SLO for ${bold(transaction)}`, () => api.setSlo(ctx.client, projectId, slo));
  emit({ projectId, ...slo }, () => {
    success(`SLO set for ${bold(transaction)}`);
    note("octri monitoring slos: how it stands on the current window");
  });
}

/** `octri monitoring slos delete <transaction>` */
export async function monitoringSloDelete(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const transaction = ctx.args.positionals.join(" ").trim();
  if (transaction === "") throw new Error('Usage: octri monitoring slos delete "<transaction>"');
  await withSpinner("Removing the SLO", () => api.deleteSlo(ctx.client, projectId, transaction));
  emit({ projectId, transaction, deleted: true }, () => success(`SLO removed from ${bold(transaction)}`));
}
