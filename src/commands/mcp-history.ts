/**
 * `octri mcp history` and `octri mcp rollback`: the MCP's publish history and
 * the way back to any publish in it.
 *
 * Every MCP Publish is a snapshot of what the server serves. A rollback
 * publishes an earlier one again, as a new publish. It rolls back the MCP
 * only: the docs and the SDK release its tools are read from stay as they are
 * today, and the preview says when they changed since.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

import * as api from "../api.js";
import { flagBool, flagList, flagNumber, flagString } from "../args.js";
import { bold, dim, green, red, yellow } from "../ui/ansi.js";
import { bytes, emit, heading, isJson, keyValues, line, note, relativeTime, success, warn } from "../ui/output.js";
import { confirm } from "../ui/prompt.js";
import { withSpinner } from "../ui/spinner.js";
import { table } from "../ui/table.js";

import type { Context } from "../context.js";

function seqArg(ctx: Context, usage: string): number | undefined {
  const [raw] = ctx.args.positionals;
  if (raw === undefined) return undefined;
  const seq = Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(seq) || seq < 1) throw new Error(usage);
  return seq;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line per kind of change, as the history page says it. */
export function diffLines(diff: api.McpSnapshotDiff): string[] {
  const out: string[] = [];
  const list = (label: string, d: api.McpListDiff) => {
    if (d.added.length > 0) out.push(`${green("+")} ${label} added: ${d.added.join(", ")}`);
    if (d.removed.length > 0) out.push(`${red("-")} ${label} removed: ${d.removed.join(", ")}`);
    if (d.changed.length > 0) out.push(`${yellow("~")} ${label} changed: ${d.changed.join(", ")}`);
  };
  list("tools", diff.tools);
  list("prompts", diff.prompts);
  list("resources", diff.resources);
  if (diff.settings.length > 0) out.push(`${yellow("~")} settings: ${diff.settings.join(", ")}`);
  return out;
}

/** The short summary a history row shows. */
export function diffSummary(diff: api.McpSnapshotDiff | null): string {
  if (diff === null) return "first kept";
  const parts: string[] = [];
  const tools = diff.tools;
  if (tools.added.length > 0) parts.push(`+${tools.added.length}`);
  if (tools.removed.length > 0) parts.push(`-${tools.removed.length}`);
  if (tools.changed.length > 0) parts.push(`~${tools.changed.length}`);
  const toolText = parts.length > 0 ? `tools ${parts.join(" ")}` : "";
  const settings = diff.settings.length > 0 ? diff.settings.join(", ") : "";
  const summary = [toolText, settings].filter((s) => s !== "").join(" · ");
  return summary !== "" ? summary : "no change";
}

function triggerLabel(entry: api.McpHistoryEntry): string {
  if (entry.trigger === "rollback") return `rollback to #${entry.restoredFrom ?? "?"}`;
  if (entry.trigger === "baseline") return "before history";
  return "publish";
}

/** What moved underneath a snapshot that a rollback leaves alone. */
function sourcesText(changed: api.McpSourcesChanged): string[] {
  return [
    ...(changed.docs ? ["the docs"] : []),
    ...(changed.sdkRelease ? ["the SDK release"] : []),
    ...(changed.signIn ? ["the sign-in settings"] : []),
  ];
}

/**
 * `octri mcp history [--limit 20] [--before <seq>]`: the publishes, newest first.
 * `octri mcp history <seq> [--download <target> --out <dir>]`: one of them, with
 * each package target rebuilt from it (name, size, sha256), or one target saved.
 */
export async function mcpHistory(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const seq = seqArg(ctx, "Usage: octri mcp history [<seq>] [--limit n] [--before seq]");
  if (seq !== undefined) {
    await mcpHistoryEntry(ctx, projectId, seq);
    return;
  }
  const limit = flagNumber(ctx.args, "limit") ?? 20;
  const before = flagNumber(ctx.args, "before");
  const history = await withSpinner("Loading publish history", () =>
    api.getMcpHistory(ctx.client, projectId, { limit, ...(before !== undefined ? { before } : {}) }),
  );
  emit({ projectId, ...history }, () => {
    heading(`MCP publish history ${dim(`(revision ${history.revision})`)}`);
    table(
      history.entries,
      [
        { header: "#", value: (e) => (e.current ? green(bold(String(e.seq))) : String(e.seq)), flex: 1, minWidth: 4 },
        { header: "when", value: (e) => relativeTime(e.at), flex: 3 },
        { header: "what", value: (e) => triggerLabel(e), flex: 3 },
        { header: "by", value: (e) => e.by ?? dim("-"), flex: 3 },
        { header: "tools", value: (e) => String(e.counts.tools), flex: 1 },
        { header: "changes", value: (e) => diffSummary(e.diff), flex: 6 },
      ],
      { emptyMessage: "No publishes recorded yet. Each MCP Publish adds one." },
    );
    if (history.hasMore) {
      const oldest = history.entries.at(-1)?.seq;
      note(`Older publishes: octri mcp history --before ${oldest ?? ""}`);
    }
    note(`Kept: the newest ${history.keep.publishes} publishes and every one from the last ${history.keep.days} days.`);
    note("octri mcp history <seq>: details · octri mcp rollback <seq>: go back to it");
  });
}

async function mcpHistoryEntry(ctx: Context, projectId: string, seq: number): Promise<void> {
  const target = flagString(ctx.args, "download");
  if (target !== undefined) {
    if (!(api.MCP_SNAPSHOT_TARGETS as readonly string[]).includes(target)) {
      throw new Error(`--download is one of ${api.MCP_SNAPSHOT_TARGETS.join(", ")}.`);
    }
    const out = resolvePath(flagString(ctx.args, "out") ?? ".");
    const chosen = api.MCP_SNAPSHOT_TARGETS.find((t) => t === target) ?? "npm";
    const { bytes: file, filename } = await withSpinner(`Rebuilding ${chosen} from publish #${seq}`, () =>
      api.downloadMcpSnapshotArtifact(ctx.client, projectId, seq, chosen),
    );
    mkdirSync(out, { recursive: true });
    const name = filename !== undefined && /^[A-Za-z0-9._-]+$/.test(filename) ? filename : `mcp-${seq}-${chosen}`;
    const path = join(out, name);
    writeFileSync(path, file);
    emit({ projectId, seq, target: chosen, path, bytes: file.length }, () =>
      success(`Saved ${bold(path)} ${dim(`(${bytes(file.length)})`)}`),
    );
    return;
  }

  const [history, artifacts] = await withSpinner(`Loading publish #${seq}`, () =>
    Promise.all([
      // The entry and the one before it, for its diff.
      api.getMcpHistory(ctx.client, projectId, { before: seq + 1, limit: 1 }),
      api.getMcpSnapshotArtifacts(ctx.client, projectId, seq),
    ]),
  );
  const entry = history.entries.find((e) => e.seq === seq);
  if (entry === undefined) throw new Error(`No publish #${seq} in this project's history.`);
  emit({ projectId, entry, artifacts: artifacts.artifacts }, () => {
    heading(`Publish #${seq}${entry.current ? ` ${green("live")}` : ""}`);
    keyValues([
      ["when", `${entry.at} (${relativeTime(entry.at)})`],
      ["what", triggerLabel(entry)],
      ["by", entry.by ?? "-"],
      ["revision", String(entry.revision)],
      ["serves", `${count(entry.counts.tools, "tool")}, ${count(entry.counts.prompts, "prompt")}, ${count(entry.counts.resources, "resource")}`],
    ]);
    if (entry.diff !== null) {
      line();
      line(bold("  Changed from the publish before"));
      const lines = diffLines(entry.diff);
      for (const text of lines.length > 0 ? lines : [dim("nothing agents see")]) line(`    ${text}`);
      const moved = sourcesText(entry.sourcesChanged ?? { docs: false, sdkRelease: false, signIn: false });
      if (moved.length > 0) line(dim(`    also changed in between: ${moved.join(", ")}`));
    }
    line();
    line(bold("  Package targets, rebuilt from this publish"));
    table(
      artifacts.artifacts,
      [
        { header: "target", value: (a) => bold(a.target), flex: 1, minWidth: 7 },
        { header: "file", value: (a) => a.fileName, flex: 4 },
        { header: "size", value: (a) => bytes(a.size), flex: 1 },
        { header: "sha256", value: (a) => dim(a.sha256), flex: 6 },
      ],
      { emptyMessage: "This publish kept nothing to rebuild packages from." },
    );
    note(`Save one: octri mcp history ${seq} --download <target> [--out dir]`);
  });
}

/**
 * `octri mcp rollback <seq> [--dry-run] [--yes] [--republish npm,pypi]`
 *
 * Shows what going back to a publish changes, then publishes it again. The
 * docs are never rolled back: when they changed since, the tools served are
 * that publish's settings over today's docs, and the preview lists what
 * differs from then. `--republish` also publishes the packages again, as a
 * new version, to registries that had a release.
 */
export async function mcpRollback(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const usage = "Usage: octri mcp rollback <seq> [--dry-run] [--yes] [--republish npm,pypi]";
  const seq = seqArg(ctx, usage);
  if (seq === undefined) throw new Error(usage);
  const registries: ("npm" | "pypi")[] = [];
  for (const registry of flagList(ctx.args, "republish")) {
    if (registry !== "npm" && registry !== "pypi") throw new Error("--republish takes npm, pypi or both.");
    registries.push(registry);
  }

  const preview = await withSpinner(`Checking publish #${seq}`, () => api.previewMcpRollback(ctx.client, projectId, seq));
  const moved = sourcesText(preview.sourcesChanged);
  const fromThen = diffLines(preview.fromSnapshot);
  const dryRun = flagBool(ctx.args, "dry-run");

  const show = () => {
    heading(`Roll back the MCP to publish #${seq}`);
    const lines = diffLines(preview.fromLive);
    line(bold("  Changes from what agents get now"));
    for (const text of lines.length > 0 ? lines : [dim("none: it serves the same as now")]) line(`    ${text}`);
    if (moved.length > 0) {
      line();
      warn(`Since #${seq}, ${moved.join(" and ")} changed. A rollback never touches them, so the tools are #${seq}'s settings over today's.`);
      for (const text of fromThen) line(`    ${text}`);
    }
    for (const registry of registries) {
      if (!preview.republish[registry]) warn(`${registry}: no published release or no linked account; it will not be published again.`);
    }
  };

  if (dryRun) {
    emit({ projectId, preview, dryRun: true }, show);
    return;
  }
  if (!isJson()) show();
  if (!flagBool(ctx.args, "yes") && !(await confirm(`Publish #${seq} again for every agent?`))) {
    warn("Nothing rolled back.");
    return;
  }

  const result = await withSpinner(`Rolling back to #${seq}`, () =>
    api.rollbackMcp(ctx.client, projectId, seq, {
      revision: preview.revision,
      ...(registries.length > 0 ? { republish: { npm: registries.includes("npm"), pypi: registries.includes("pypi") } } : {}),
    }),
  );
  emit({ projectId, ...result }, () => {
    success(`Rolled back to #${seq}. Agents are served it now (publish #${result.seq}, ${count(result.tools, "tool")}).`);
    for (const pkg of result.packages) {
      if (pkg.status === "publishing") success(`${pkg.registry}: publishing ${pkg.version ?? ""}`);
      else warn(`${pkg.registry}: ${pkg.error ?? "not published"}`);
    }
  });
}
