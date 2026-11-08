/**
 * `octri mcp …` for the hosted MCP server as it runs: its custom domain, who
 * can reach it (installations and signed-in people), what agents tried to
 * change (the audit log), what agents were told changed, and which tools sit
 * behind a failing endpoint.
 *
 * None of these wait for Publish. A domain is gated by DNS, an installation is
 * a credential like an API key, and the rest only read.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

import * as api from "../api.js";
import { flagBool, flagList, flagNumber, flagString } from "../args.js";
import { bold, dim, green, red, yellow } from "../ui/ansi.js";
import {
  bytes,
  emit,
  heading,
  keyValues,
  line,
  note,
  relativeTime,
  success,
  warn,
} from "../ui/output.js";
import { NonInteractiveError, text } from "../ui/prompt.js";
import { withSpinner } from "../ui/spinner.js";
import { table } from "../ui/table.js";

import type { Context } from "../context.js";

// ─── Custom domain ────────────────────────────────────────────────────────────

function domainStatus(status: string): string {
  if (status === "verified") return green(status);
  if (status === "failed") return red(status);
  return yellow(status);
}

/** `unmanaged`: whatever terminates TLS in front of the API holds the certificate. */
function certificateStatus(status: NonNullable<api.McpDomain["domain"]>["certificate"]["status"]): string {
  if (status === "active") return green(status);
  if (status === "failed") return red(status);
  if (status === "unmanaged") return dim(status);
  return yellow(status);
}

/** `octri mcp domain`:the hosted server's custom host, its records and certificate. */
export async function mcpDomain(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const result = await withSpinner("Loading MCP domain", () => api.getMcpDomain(ctx.client, projectId));

  emit(result, () => {
    heading("MCP domain");
    if (result.domain === null) {
      note("No custom domain. Run `octri mcp domain set mcp.example.com`.");
      line(dim(`  CNAME target: ${result.cnameTarget}`));
      return;
    }
    const { domain } = result;
    keyValues([
      ["hostname", bold(domain.hostname)],
      ["status", domainStatus(domain.status)],
      ["certificate", certificateStatus(domain.certificate.status)],
      ["serves", result.url ?? dim("not yet")],
      ["added", relativeTime(domain.addedAt)],
      ["checked", relativeTime(domain.lastCheckedAt ?? undefined)],
      ...(domain.lastError === null ? [] : ([["last error", red(domain.lastError)]] as const)),
      ...(domain.certificate.detail === null ? [] : ([["certificate note", domain.certificate.detail]] as const)),
    ]);
    if (result.instructions !== null) {
      line();
      heading("DNS records to add");
      for (const record of [result.instructions.cnameRecord, result.instructions.txtRecord]) {
        line(`  ${bold(record.type)} ${record.name}`);
        line(dim(`      ${record.value}`));
      }
      note("octri mcp domain verify: once the records have propagated");
    }
  });
}

/** `octri mcp domain set <hostname>`: add the host, or replace the one there. */
export async function mcpDomainSet(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const hostname = ctx.args.positionals[0] ?? flagString(ctx.args, "hostname");
  if (hostname === undefined) throw new Error("Usage: octri mcp domain set <hostname>");
  const result = await withSpinner(`Registering ${bold(hostname)}`, () => api.setMcpDomain(ctx.client, projectId, hostname));
  emit(result, () => {
    success(`${hostname} registered. Now add the DNS records.`);
    note("octri mcp domain: shows the exact CNAME and TXT values");
  });
}

/** `octri mcp domain verify`: check the records now. */
export async function mcpDomainVerify(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const result = await withSpinner("Checking DNS", () => api.verifyMcpDomain(ctx.client, projectId));
  emit(result, () => {
    if (result.url !== null) {
      success(`${result.domain?.hostname ?? "The domain"} is verified. Agents connect at ${bold(result.url)}`);
      return;
    }
    // Verified DNS with a certificate still on its way: it serves shortly.
    warn(`DNS is verified; the certificate is ${result.domain?.certificate.status ?? "pending"}.`);
    note("Re-run `octri mcp domain` in a minute to see it serve.");
  });
}

/** `octri mcp domain remove --yes` */
export async function mcpDomainRemove(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  if (!flagBool(ctx.args, "yes")) {
    warn("Agents connected through the custom host lose it at once. Re-run with --yes.");
    return;
  }
  await withSpinner("Removing MCP domain", () => api.removeMcpDomain(ctx.client, projectId));
  emit({ removed: true }, () => success("MCP domain removed. The default address still serves."));
}

// ─── Installations ────────────────────────────────────────────────────────────

const SCHEMES: readonly api.McpInstallation["scheme"][] = ["apiKey", "bearer", "basic"];
const ACCESS_KINDS: readonly (keyof api.McpInstallationAccess)[] = ["token", "team", "link"];

/**
 * The secret for an installation: from the variable `--secret-env` names, from
 * stdin with `--stdin`, else asked for, masked. Never a flag value, which would
 * land in shell history.
 */
async function readSecret(ctx: Context, label: string): Promise<string> {
  const envName = flagString(ctx.args, "secret-env");
  let secret: string;
  if (envName !== undefined) {
    // `--secret-env $TOKEN` hands over the secret itself, expanded by the
    // shell. Never echo a value that is not a variable name: it may be the key.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
      throw new Error("--secret-env takes a variable's name, e.g. --secret-env API_TOKEN (no $).");
    }
    secret = process.env[envName] ?? "";
    if (secret === "") throw new Error(`$${envName} is empty or not set.`);
  } else if (flagBool(ctx.args, "stdin")) {
    if (process.stdin.isTTY === true) throw new Error("--stdin reads a piped secret: echo \"$TOKEN\" | octri …");
    secret = readFileSync(0, "utf8").trim();
  } else {
    try {
      secret = await text(label, { secret: true });
    } catch (err) {
      // The prompt's own advice is to pass a flag, which this command refuses.
      if (err instanceof NonInteractiveError) {
        throw new Error(`${label} is required. In a script, pass --secret-env <VAR> or pipe it with --stdin.`);
      }
      throw err;
    }
  }
  if (secret === "") throw new Error(`${label} is required.`);
  return secret;
}

/**
 * A list flag that must carry a value. A bare `--deny` parses as true, which
 * would read as an empty list and silently clear it; `--deny=` clears on purpose.
 */
export function listFlag(ctx: Context, name: string): string[] | undefined {
  const value = ctx.args.flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`--${name} needs a value: --${name} a,b, or --${name}= to clear it.`);
  return flagList(ctx.args, name);
}

/** `--scheme apiKey|bearer|basic` plus its secret, as the API takes it. */
export async function credentialFromFlags(ctx: Context): Promise<api.McpInstallationCredential> {
  const scheme = flagString(ctx.args, "scheme");
  if (scheme === undefined || !SCHEMES.includes(scheme as api.McpInstallation["scheme"])) {
    throw new Error(`--scheme is one of ${SCHEMES.join(", ")}.`);
  }
  if (scheme === "basic") {
    const username = flagString(ctx.args, "username");
    if (username === undefined) throw new Error("--scheme basic needs --username.");
    return { kind: "basic", username, password: await readSecret(ctx, "Password") };
  }
  if (scheme === "bearer") return { kind: "bearer", token: await readSecret(ctx, "Bearer token") };
  const headerName = flagString(ctx.args, "header");
  return { kind: "apiKey", key: await readSecret(ctx, "API key"), ...(headerName === undefined ? {} : { headerName }) };
}

/** `--access token,team,link`, all three named; undefined when the flag is absent. */
export function accessFromFlag(ctx: Context): api.McpInstallationAccess | undefined {
  if (ctx.args.flags["access"] === undefined) return undefined;
  const kinds = flagList(ctx.args, "access");
  const unknown = kinds.filter((kind) => !ACCESS_KINDS.includes(kind as keyof api.McpInstallationAccess));
  if (unknown.length > 0 || kinds.length === 0) {
    throw new Error(`--access lists any of ${ACCESS_KINDS.join(", ")}, comma-separated.`);
  }
  return { token: kinds.includes("token"), team: kinds.includes("team"), link: kinds.includes("link") };
}

/** The limits with any of `--read-only`, `--dry-run` (or their `--no-` forms) and `--deny a,b` applied. */
export function limitsFromFlags(ctx: Context, base: api.McpInstallationLimits): api.McpInstallationLimits {
  const readOnly = ctx.args.flags["read-only"];
  const dryRun = ctx.args.flags["dry-run"];
  return {
    readOnly: typeof readOnly === "boolean" ? readOnly : base.readOnly,
    dryRun: typeof dryRun === "boolean" ? dryRun : base.dryRun,
    deniedTools: listFlag(ctx, "deny") ?? base.deniedTools,
  };
}

function accessText(access: api.McpInstallationAccess): string {
  const who = ACCESS_KINDS.filter((kind) => access[kind]);
  return who.length === 0 ? dim("nobody") : who.join(", ");
}

function limitsText(limits: api.McpInstallationLimits): string {
  const parts = [
    ...(limits.readOnly ? [yellow("read-only")] : []),
    ...(limits.dryRun ? [yellow("dry run")] : []),
    ...(limits.deniedTools.length > 0 ? [`${limits.deniedTools.length} denied`] : []),
  ];
  return parts.length === 0 ? dim("none") : parts.join(", ");
}

/** The one-time token after a create or rotation, loud enough not to be missed. */
function showToken(result: api.McpInstallationSecret): void {
  if (result.token === null) return;
  line();
  line(`  ${bold(result.token)}`);
  warn("Copy this token now. It is not shown again.");
}

/** `octri mcp installations`: named connections that carry a stored credential. */
export async function mcpInstallations(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const installations = await withSpinner("Loading installations", () => api.listMcpInstallations(ctx.client, projectId));

  emit({ projectId, installations }, () => {
    heading(`MCP installations ${dim(`(${installations.length})`)}`);
    table(
      installations,
      [
        { header: "id", value: (i) => dim(i.id), flex: 4, minWidth: 12 },
        { header: "name", value: (i) => bold(i.name), flex: 2, minWidth: 14 },
        { header: "credential", value: (i) => `${i.scheme} ${dim(i.credentialHint)}`, flex: 3 },
        { header: "access", value: (i) => accessText(i.access), flex: 4 },
        { header: "limits", value: (i) => limitsText(i.limits), flex: 4 },
        { header: "used", value: (i) => relativeTime(i.lastUsedAt ?? undefined), flex: 6 },
      ],
      { emptyMessage: "No installations. octri mcp installations create <name> --scheme bearer" },
    );
  });
}

/**
 * `octri mcp installations create <name> --scheme apiKey|bearer|basic
 *    [--header X-API-Key] [--username u] [--secret-env VAR | --stdin]
 *    [--access token,team,link] [--read-only] [--dry-run] [--deny tool,tool]`
 */
export async function mcpInstallationCreate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const name = ctx.args.positionals.join(" ").trim();
  if (name === "") {
    throw new Error("Usage: octri mcp installations create <name> --scheme <apiKey|bearer|basic> [--secret-env VAR]");
  }
  const access = accessFromFlag(ctx) ?? { token: true, team: false, link: false };
  const limits = limitsFromFlags(ctx, { readOnly: false, dryRun: false, deniedTools: [] });
  // The API says the same; checked first so no secret is read for a refusal.
  if (access.link && !limits.readOnly) throw new Error("Anyone with the link can use it only when it is --read-only.");
  const credential = await credentialFromFlags(ctx);

  const result = await withSpinner(`Creating ${bold(name)}`, () =>
    api.createMcpInstallation(ctx.client, projectId, { name, credential, access, limits }),
  );
  emit({ projectId, ...result }, () => {
    success(`${bold(result.installation.name)} created ${dim(`(${result.installation.id})`)}`);
    keyValues([["url", result.installation.url]]);
    showToken(result);
  });
}

/** `octri mcp installations update <id> [--name n] [--access …] [--read-only|--no-read-only] [--dry-run|--no-dry-run] [--deny …]` */
export async function mcpInstallationUpdate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri mcp installations update <id> [--name …] [--access …] [--read-only]");
  const current = (await api.listMcpInstallations(ctx.client, projectId)).find((i) => i.id === id);
  if (current === undefined) throw new Error(`No installation ${id}. octri mcp installations lists them.`);

  // Access and limits go whole, so a flag left out keeps what is there now.
  const name = flagString(ctx.args, "name");
  const access = accessFromFlag(ctx);
  const limitFlags = ["read-only", "dry-run", "deny"].some((flag) => ctx.args.flags[flag] !== undefined);
  const change = {
    ...(name === undefined ? {} : { name }),
    ...(access === undefined ? {} : { access }),
    ...(limitFlags ? { limits: limitsFromFlags(ctx, current.limits) } : {}),
  };
  if (Object.keys(change).length === 0) throw new Error("Nothing to change. Pass --name, --access, --read-only, --dry-run or --deny.");

  const result = await withSpinner(`Updating ${bold(current.name)}`, () =>
    api.updateMcpInstallation(ctx.client, projectId, id, change),
  );
  emit({ projectId, ...result }, () => {
    success(`${bold(result.installation.name)} updated`);
    keyValues([
      ["access", accessText(result.installation.access)],
      ["limits", limitsText(result.installation.limits)],
    ]);
    // Turning token access on issues a token.
    showToken(result);
  });
}

/** `octri mcp installations credential <id> --scheme … [--secret-env VAR | --stdin]`: swap the stored key. */
export async function mcpInstallationCredential(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri mcp installations credential <id> --scheme <apiKey|bearer|basic>");
  const credential = await credentialFromFlags(ctx);
  const { installation } = await withSpinner("Replacing the credential", () =>
    api.replaceMcpInstallationCredential(ctx.client, projectId, id, credential),
  );
  emit({ projectId, installation }, () =>
    success(`${bold(installation.name)} now sends ${installation.scheme} ${dim(installation.credentialHint)}`),
  );
}

/** `octri mcp installations rotate <id>`: a new token; the old one stops at once. */
export async function mcpInstallationRotate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri mcp installations rotate <id>");
  const result = await withSpinner("Rotating the token", () => api.rotateMcpInstallationToken(ctx.client, projectId, id));
  emit({ projectId, ...result }, () => {
    success(`${bold(result.installation.name)} has a new token. The old one no longer works.`);
    showToken(result);
  });
}

/** `octri mcp installations revoke <id> --yes` */
export async function mcpInstallationRevoke(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri mcp installations revoke <id> --yes");
  if (!flagBool(ctx.args, "yes")) {
    warn("Revoking deletes the stored credential and cuts off every agent using it. Re-run with --yes.");
    return;
  }
  await withSpinner("Revoking", () => api.revokeMcpInstallation(ctx.client, projectId, id));
  emit({ projectId, id, revoked: true }, () => success(`Installation ${id} revoked.`));
}

function connectionsTable(connections: readonly api.McpConnection[], empty: string): void {
  table(
    connections,
    [
      { header: "id", value: (c) => dim(c.id), flex: 4, minWidth: 12 },
      { header: "client", value: (c) => bold(c.clientName), flex: 2, minWidth: 12 },
      { header: "who", value: (c) => c.label ?? dim("unknown"), flex: 2 },
      { header: "signed in", value: (c) => relativeTime(c.createdAt), flex: 6 },
      { header: "used", value: (c) => relativeTime(c.lastUsedAt ?? undefined), flex: 6 },
      { header: "", value: (c) => (c.needsReauth ? yellow("sign in again") : ""), flex: 6 },
    ],
    { emptyMessage: empty },
  );
}

/** `octri mcp installations connections <id>`: people signed in through one installation. */
export async function mcpInstallationConnections(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [id] = ctx.args.positionals;
  if (id === undefined) throw new Error("Usage: octri mcp installations connections <id>");
  const connections = await withSpinner("Loading connections", () =>
    api.listMcpInstallationConnections(ctx.client, projectId, id),
  );
  emit({ projectId, id, connections }, () => {
    heading(`Signed in through ${id} ${dim(`(${connections.length})`)}`);
    connectionsTable(connections, "Nobody is signed in through this installation.");
  });
}

// ─── Sign-in connections ──────────────────────────────────────────────────────

/** `octri mcp connections`: people signed in to the hosted server with Octri sign-in. */
export async function mcpConnections(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const connections = await withSpinner("Loading connections", () => api.listMcpConnections(ctx.client, projectId));
  emit({ projectId, connections }, () => {
    heading(`MCP sign-ins ${dim(`(${connections.length})`)}`);
    connectionsTable(connections, "Nobody is signed in.");
    if (connections.length > 0) note("octri mcp connections revoke <id> · revoke --all --yes");
  });
}

/** `octri mcp connections revoke <id>` or `revoke --all --yes`: sign people out. */
export async function mcpConnectionRevoke(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [grantId] = ctx.args.positionals;
  if (flagBool(ctx.args, "all")) {
    if (!flagBool(ctx.args, "yes")) {
      warn("This signs out everyone using the hosted server. Re-run with --yes.");
      return;
    }
    const { signedOut } = await withSpinner("Signing everyone out", () => api.revokeAllMcpConnections(ctx.client, projectId));
    emit({ projectId, signedOut }, () => success(`Signed out ${signedOut} ${signedOut === 1 ? "person" : "people"}.`));
    return;
  }
  if (grantId === undefined) throw new Error("Usage: octri mcp connections revoke <id> | --all --yes");
  await withSpinner("Signing out", () => api.revokeMcpConnection(ctx.client, projectId, grantId));
  emit({ projectId, id: grantId, revoked: true }, () => success(`Signed out ${grantId}.`));
}

/** `octri mcp connections mine`: what Octri holds for you, on any installation. */
export async function mcpConnectionsMine(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const connections = await withSpinner("Loading your connections", () => api.listOwnMcpConnections(ctx.client, projectId));
  emit({ projectId, connections }, () => {
    heading(`Your MCP connections ${dim(`(${connections.length})`)}`);
    table(
      connections,
      [
        { header: "id", value: (c) => dim(c.id), flex: 4, minWidth: 12 },
        { header: "installation", value: (c) => bold(c.installationName), flex: 2, minWidth: 12 },
        { header: "client", value: (c) => c.clientName, flex: 3 },
        { header: "used", value: (c) => relativeTime(c.lastUsedAt ?? undefined), flex: 6 },
      ],
      { emptyMessage: "You are not signed in anywhere." },
    );
    if (connections.length > 0) note("octri mcp connections forget <id>: end one");
  });
}

/** `octri mcp connections forget <id>`: end one of your own. */
export async function mcpConnectionForget(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const [grantId] = ctx.args.positionals;
  if (grantId === undefined) throw new Error("Usage: octri mcp connections forget <id>");
  await withSpinner("Ending the connection", () => api.removeOwnMcpConnection(ctx.client, projectId, grantId));
  emit({ projectId, id: grantId, removed: true }, () => success(`Connection ${grantId} ended.`));
}

// ─── Audit log ────────────────────────────────────────────────────────────────

/** The filters shared by `mcp audit` and `mcp audit export`, checked before any request. */
export function auditFilters(ctx: Context): Omit<api.McpAuditFilters, "cursor" | "limit"> {
  const outcome = flagString(ctx.args, "outcome");
  const source = flagString(ctx.args, "source");
  if (outcome !== undefined && !(api.MCP_AUDIT_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new Error(`--outcome is one of ${api.MCP_AUDIT_OUTCOMES.join(", ")}.`);
  }
  if (source !== undefined && !(api.MCP_AUDIT_SOURCES as readonly string[]).includes(source)) {
    throw new Error(`--source is one of ${api.MCP_AUDIT_SOURCES.join(", ")}.`);
  }
  // Dates as the API takes them: full ISO datetimes. A bare day is the whole
  // day in UTC: `--from` its first moment, `--to` its last, so `--to` includes it.
  const iso = (flag: "from" | "to"): string | undefined => {
    const value = flagString(ctx.args, flag);
    if (value === undefined) return undefined;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const date = new Date(day ? `${value}T${flag === "from" ? "00:00:00.000" : "23:59:59.999"}Z` : value);
    if (Number.isNaN(date.getTime())) throw new Error(`--${flag} takes a date, e.g. 2026-11-01.`);
    return date.toISOString();
  };
  return {
    tool: flagString(ctx.args, "tool"),
    outcome: outcome as api.McpAuditFilters["outcome"],
    source: source as api.McpAuditFilters["source"],
    who: flagString(ctx.args, "who"),
    from: iso("from"),
    to: iso("to"),
  };
}

function auditOutcome(outcome: api.McpAuditEntry["outcome"]): string {
  if (outcome === "ok") return green(outcome);
  if (outcome === "error") return red(outcome);
  return yellow(outcome);
}

/** `octri mcp audit [--tool --outcome --source --who --from --to] [--limit 50] [--cursor id]`: attempted writes, newest first. */
export async function mcpAudit(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const limit = flagNumber(ctx.args, "limit") ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("--limit takes 1 to 200.");
  const filters = { ...auditFilters(ctx), limit, cursor: flagString(ctx.args, "cursor") };
  const page = await withSpinner("Loading the audit log", () => api.getMcpAudit(ctx.client, projectId, filters));

  emit({ projectId, ...page }, () => {
    heading(`MCP audit log ${dim(`(${page.entries.length}, kept ${page.retentionDays} days)`)}`);
    if (page.retentionDays === 0) {
      note("This plan keeps no audit log.");
      return;
    }
    table(
      page.entries,
      [
        { header: "when", value: (e) => relativeTime(e.at), flex: 6 },
        { header: "tool", value: (e) => bold(e.tool), flex: 2, minWidth: 16 },
        { header: "request", value: (e) => dim(`${e.method} ${e.path}`), flex: 1, minWidth: 16 },
        { header: "outcome", value: (e) => auditOutcome(e.outcome), flex: 6 },
        { header: "who", value: (e) => e.identity ?? e.installation ?? dim(e.source), flex: 3 },
      ],
      { emptyMessage: "No attempted writes match." },
    );
    if (page.nextCursor !== null) note(`More: octri mcp audit --cursor ${page.nextCursor}`);
  });
}

/** `octri mcp audit export [--format csv|json] [--out file] [filters]`: every match, arguments already redacted. */
export async function mcpAuditExport(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const format = flagString(ctx.args, "format") ?? "csv";
  if (format !== "csv" && format !== "json") throw new Error("--format is csv or json.");
  const filters = auditFilters(ctx);
  const { bytes: file, filename } = await withSpinner("Exporting the audit log", () =>
    api.exportMcpAudit(ctx.client, projectId, format, filters),
  );
  const name = filename !== undefined && /^[A-Za-z0-9._-]+$/.test(filename) ? filename : `mcp-audit.${format}`;
  // `--out` is a file, or a folder the file lands in under the API's name.
  const out = flagString(ctx.args, "out");
  const path =
    out === undefined
      ? resolvePath(name)
      : existsSync(out) && statSync(out).isDirectory()
        ? join(resolvePath(out), name)
        : resolvePath(out);
  writeFileSync(path, file);
  emit({ projectId, path, bytes: file.length }, () => success(`Saved ${bold(path)} ${dim(`(${bytes(file.length)})`)}`));
}

// ─── What changed, outages ────────────────────────────────────────────────────

function changeLabel(change: api.McpToolChange): string {
  const status = change.breaking ? red(change.status) : change.status === "added" ? green(change.status) : yellow(change.status);
  const was = change.previousName !== undefined ? dim(` (was ${change.previousName})`) : "";
  const params = [
    ...(change.params?.added ?? []).map((p) => `+${p.name}${p.required ? "*" : ""}`),
    ...(change.params?.removed ?? []).map((name) => `-${name}`),
    ...(change.params?.changed ?? []).map((p) => `~${p.name}`),
  ];
  return `${status} ${bold(change.name)}${was}${params.length > 0 ? dim(`  ${params.join(" ")}`) : ""}`;
}

/** `octri mcp changes [--limit 5]`: the releases agents were told about, newest first. */
export async function mcpChanges(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const result = await withSpinner("Loading tool changes", () => api.getMcpChanges(ctx.client, projectId));
  const shown = result.releases.slice(0, flagNumber(ctx.args, "limit") ?? 5);

  emit({ projectId, ...result }, () => {
    heading(`What changed for agents ${result.enabled ? green("notices on") : dim("notices off")}`);
    if (shown.length === 0) {
      note("No tool releases yet. Each MCP Publish that changes a tool records one.");
      return;
    }
    for (const release of shown) {
      line();
      line(`  ${bold(`release ${release.release}`)} ${dim(relativeTime(release.at))}${release.apiVersion === undefined ? "" : dim(` · API ${release.apiVersion}`)}`);
      if (release.changes.length === 0) line(dim("    no tool changed"));
      for (const change of release.changes) line(`    ${changeLabel(change)}`);
    }
    if (shown.length < result.releases.length) note(`${result.releases.length - shown.length} older; --limit shows more.`);
  });
}

/**
 * `octri mcp outages [--fail]`: tools behind a failing endpoint.
 *
 * `--fail` exits 1 while any is, for CI, and also while the monitor cannot be
 * reached: an unknown state is not a pass. A project without monitoring has
 * no checks to fail, so it passes.
 */
export async function mcpOutages(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const overview = await withSpinner("Checking endpoints", () => api.getMcpOutages(ctx.client, projectId));
  const failing = overview.apiDown !== null || overview.failing.length > 0;
  const unknown = overview.connected && !overview.available;

  emit({ projectId, ...overview }, () => {
    heading(`MCP outage warnings ${overview.enabled ? green("on") : dim("off")}`);
    if (!overview.connected) {
      note("Monitoring is not connected, so no tool has a check. octri monitoring enable");
      return;
    }
    if (!overview.available) warn("The monitor could not be reached just now; nothing below is current.");
    keyValues([["covered", `${overview.monitoredTools} of ${overview.totalTools} tools have an uptime check`]]);
    if (overview.apiDown !== null) warn(`The whole API is ${overview.apiDown.state} (${overview.apiDown.reason}) since ${relativeTime(overview.apiDown.since ?? undefined)}.`);
    table(
      overview.failing,
      [
        { header: "tool", value: (f) => bold(f.tool), flex: 2, minWidth: 18 },
        { header: "state", value: (f) => (f.status.state === "down" ? red("down") : yellow("degraded")), flex: 6 },
        { header: "reason", value: (f) => `${f.status.reason}${f.status.statusCode === null ? "" : ` ${f.status.statusCode}`}`, flex: 5 },
        { header: "since", value: (f) => relativeTime(f.status.since ?? undefined), flex: 6 },
      ],
      { emptyMessage: "Every monitored tool is healthy." },
    );
  });

  if ((failing || unknown) && flagBool(ctx.args, "fail")) {
    if (unknown) warn("--fail: the monitor could not be reached, so the outage state is unknown.");
    process.exitCode = 1;
  }
}
