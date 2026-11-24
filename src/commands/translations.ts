/**
 * `octri docs translate` and `octri docs translations status`: AI translation
 * of the docs into a language on credits, and how far each language has got
 * (spec 11.4). The run's price is shown first, and nothing is spent until the
 * person says yes or passes `--yes`.
 */

import { flagBool, flagString } from "../args.js";
import * as api from "../api.js";
import type { Context } from "../context.js";
import { bold, dim, green, yellow } from "../ui/ansi.js";
import { emit, heading, isJson, keyValues, line, note, success, warn } from "../ui/output.js";
import { confirm } from "../ui/prompt.js";
import { withSpinner } from "../ui/spinner.js";
import { table } from "../ui/table.js";

const SCOPE_FLAGS: readonly { flag: string; scope: api.TranslationScope; label: string }[] = [
  { flag: "missing", scope: "missing", label: "untranslated text" },
  { flag: "stale", scope: "stale", label: "text whose source changed" },
  { flag: "all", scope: "language", label: "every page" },
];

/** The one scope flag given; `--missing` when none is. */
export function translationScope(ctx: Context): (typeof SCOPE_FLAGS)[number] {
  const given = SCOPE_FLAGS.filter((s) => flagBool(ctx.args, s.flag));
  if (given.length > 1) throw new Error("Pass one of --missing, --stale or --all.");
  return given[0] ?? SCOPE_FLAGS[0]!;
}

function requireLocale(ctx: Context, usage: string): string {
  const locale = flagString(ctx.args, "locale") ?? ctx.args.positionals[0];
  if (locale === undefined || locale === "") throw new Error(`Usage: ${usage}`);
  return locale;
}

function percent(part: number, total: number): string {
  return total === 0 ? "-" : `${Math.round((part / total) * 100)}%`;
}

/**
 * `octri docs translate --locale fr [--missing|--stale|--all] [--publish] [--yes]`
 *
 * Prints the credit estimate, then asks. Without a terminal to ask in (a
 * script, `--json`), it stops after the estimate unless `--yes` is passed.
 */
export async function docsTranslate(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const locale = requireLocale(ctx, "octri docs translate --locale <code> [--missing|--stale|--all] [--publish] [--yes]");
  const scope = translationScope(ctx);
  const publish = flagBool(ctx.args, "publish");
  const body: api.TranslationRunBody = { locale, scope: scope.scope, ...(publish ? { publish: true } : {}) };

  const estimate = await withSpinner(`Estimating ${dim(`${locale}, ${scope.label}`)}`, () =>
    api.estimateTranslation(ctx.client, projectId, body),
  );

  if (api.nothingToTranslate(estimate)) {
    emit({ estimate, job: null }, () => success(`Nothing to translate into ${bold(locale)}: ${scope.label} is already done.`));
    return;
  }

  const yes = flagBool(ctx.args, "yes");
  const short = api.unaffordableRun(estimate);
  if (yes && short !== null) {
    printEstimate(estimate, scope.label, publish);
    throw new Error(short);
  }
  if (!yes) {
    if (isJson() || process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
      emit({ estimate, job: null, confirmed: false }, () => {
        printEstimate(estimate, scope.label, publish);
        warn("Nothing was spent. Re-run with --yes to start the run.");
      });
      return;
    }
    printEstimate(estimate, scope.label, publish);
    if (short !== null) {
      warn(short);
      process.exitCode = 1;
      return;
    }
    if (!(await confirm(`Spend about ${estimate.credits} credits?`))) {
      note("Nothing was spent.");
      return;
    }
  }

  const started = await withSpinner("Starting the run", () => api.startTranslation(ctx.client, projectId, body));
  emit({ estimate, ...started }, () => {
    if (started.job === null) {
      success(`Nothing to translate into ${bold(locale)}.`);
      return;
    }
    const { job } = started;
    success(`${started.created === false ? "Already running" : "Started"}: ${bold(job.id)} ${dim(`(${job.state})`)}`);
    line(
      dim(
        job.publish
          ? "Translations publish as they finish."
          : "Translations land as drafts. Review and publish them in API Studio.",
      ),
    );
  });
}

function printEstimate(estimate: api.TranslationEstimate, scope: string, publish: boolean): void {
  heading(`Translate into ${estimate.locale}`);
  keyValues([
    ["covers", scope],
    ["pages and items", String(estimate.sources)],
    ["words for the AI", String(estimate.words)],
    ["reused from memory", String(estimate.segments.memory)],
    ["kept as a person wrote them", String(estimate.segments.waitingForPerson)],
    ["credits", estimate.affordable ? bold(String(estimate.credits)) : yellow(`${estimate.credits} (more than the balance)`)],
    ["then", publish ? "publish" : "drafts for review"],
  ]);
}

/** `octri docs translations status [--locale fr]` */
export async function docsTranslationsStatus(ctx: Context): Promise<void> {
  const projectId = ctx.projectId();
  const locale = flagString(ctx.args, "locale");
  const coverage = await withSpinner("Loading translation coverage", () =>
    api.translationCoverage(ctx.client, projectId, locale),
  );
  const languages = api.summariseCoverage(coverage);

  emit({ projectId, sourceLocale: coverage.sourceLocale, languages, ...(locale !== undefined ? { rows: coverage.rows } : {}) }, () => {
    heading(`Translations ${dim(`(source ${coverage.sourceLocale})`)}`);
    table(
      languages,
      [
        { header: "language", value: (l) => bold(l.code), flex: 2, minWidth: 8 },
        { header: "status", value: (l) => (l.readOnly !== null ? yellow("read-only") : l.status === "live" ? green("live") : dim("draft")), flex: 3 },
        { header: "translated", value: (l) => `${percent(l.translated, l.total)} ${dim(`${l.translated}/${l.total}`)}`, flex: 3 },
        { header: "stale", value: (l) => (l.stale > 0 ? yellow(String(l.stale)) : dim("0")), flex: 4 },
        { header: "reviewed", value: (l) => percent(l.reviewed, l.total), flex: 4 },
        { header: "unpublished", value: (l) => (l.unpublished > 0 ? String(l.unpublished) : dim("0")), flex: 4 },
        { header: "not started", value: (l) => (l.notStarted > 0 ? yellow(String(l.notStarted)) : dim("0")), flex: 4 },
      ],
      { emptyMessage: "This site has one language. Add one in API Studio under Settings, Languages." },
    );
    if (locale === undefined) return;
    const code = languages[0]?.code ?? locale;
    const behind = coverage.rows.filter((row) => {
      if (api.notStartedIn(row, code)) return true;
      const cell = row.cells[code];
      return cell !== undefined && (cell.translated < cell.total || cell.stale > 0);
    });
    if (behind.length === 0) return;
    line("");
    heading(`Not done in ${code} ${dim(`(${behind.length})`)}`);
    table(
      behind,
      [
        { header: "item", value: (row) => row.label, flex: 1, minWidth: 16 },
        { header: "kind", value: (row) => dim(row.kind), flex: 5 },
        { header: "translated", value: (row) => { const c = row.cells[code]; return c === undefined ? yellow("not started") : `${c.translated}/${c.total}`; }, flex: 4 },
        { header: "stale", value: (row) => String(row.cells[code]?.stale ?? 0), flex: 5 },
      ],
    );
  });
}
