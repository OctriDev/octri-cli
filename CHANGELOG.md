# Changelog

## 1.5.0

- C# (`csharp`) and Elixir (`elixir`) work wherever a command takes a language.
- `octri monitoring sources upload` also sends `.ex`, `.exs`, `.erl`, `.heex`,
  `.fs`, `.vb`, `.razor` and `.cshtml` files. It skips `_build`, `deps` beside a
  `mix.exs`, and `bin` and `obj` beside a .NET project file.

## 1.4.0

- `octri docs feedback set suggestEdits=true raiseIssue=true` turns the
  "Suggest edits" and "Raise issue" links on docs pages on or off. Both links go
  to your public repository, and Suggest edits also needs GitHub sync from it.
  `enabled` sets the page feedback widget, like `on` and `off`.
- `octri docs feedback` shows the two links as well. `--json` carries
  `suggestEditsEnabled` and `raiseIssueEnabled`.
- The MCP tool that updates docs settings takes `suggest_edits_enabled` and
  `raise_issue_enabled`, and the one that reads them returns both.

## 1.3.0

- `octri sdk builds` and `octri sdk artifacts` show whether each SDK is Ready,
  as the dashboard does: `Ready`, `Checks running`, `Checks failed` with a link
  to the run, or `Source ready`. `--json` carries `readiness`,
  `repositoryCheck` and `pullRequestUrl`.
- `octri sdk watch <buildId> --wait-for-checks` also waits for the checks in
  your SDK repositories, for 30 minutes unless `--checks-timeout <minutes>` says
  otherwise. It exits 1 if a check fails, is still running at the timeout, or
  the pull request is not merged. Without the flag, watch is unchanged.
- The MCP tool `octri_wait_for_build` takes `wait_for_checks`, off by default.

## 1.2.0

- `octri mcp history` lists each MCP publish, and `octri mcp rollback` puts an
  earlier one back. The CLI's MCP server has tools for both.
- `octri monitoring checks run <id>` exits 1 when the check fails. `--all` runs
  every enabled check and exits 1 if any failed, or if none is enabled.
- Global flags work before the command: `octri --project p1 sdk build` used to
  print the help and exit 0.
- With an API key set, a command that needs a signed-in user now says so.

## 1.1.0

- `octri mcp serve` runs on MCP SDK v2 (`@modelcontextprotocol/server` in place
  of `@modelcontextprotocol/sdk`) and serves protocol revision 2026-07-28 next
  to the 2025 revisions. A client that negotiates it sends each request on its
  own; the tools and their flags are the same in both.

## 1.0.9

- `octri docs translate --locale fr [--missing|--stale|--all] [--publish] [--yes]`
  translates the docs into a language with AI, on credits. It prints the
  estimate and asks first; without a terminal it stops there unless `--yes`.
- `octri docs translations status [--locale fr]` shows how far each language
  has got.
- MCP tools `octri_translate_docs` (estimate only until `confirm: true`) and
  `octri_translations_status`.

## 1.0.8

- `octri mcp serve` now has a tool for every CLI command. A test fails when a
  new command has none.
- `octri mcp serve --allow-credentials`: tools that return or change a
  credential, grant access, or change this machine's CLI session. Passwords
  and installation credentials are read from a named environment variable.

Commands, and matching MCP tools, for dashboard features the CLI could not
reach.

- `octri mcp domain`: put the hosted MCP server on your own host, show the DNS
  records, verify them, and remove the host.
- `octri mcp installations`: create, update, rotate the token of, and revoke
  stored-key installations, and list who signed in through one. The secret is
  read from `--secret-env VAR`, from stdin with `--stdin`, or asked for, never
  from a flag value. The installation token prints once.
- `octri mcp connections`: list and sign out people signed in through Octri
  sign-in (`revoke <id>`, or `revoke --all --yes`), and see or end your own
  (`mine`, `forget`).
- `octri mcp audit`: the attempted-writes log, filtered by tool, outcome,
  source, person and date; `export` saves it as CSV or JSON.
- `octri mcp changes` and `octri mcp outages`: the change notices agents were
  given, and which tools sit behind a failing endpoint. `--fail` exits 1 for
  CI while any is, and while the monitor cannot be reached.
- `octri mcp score ignore <key>` and `restore <key>`: dismiss a finding. Only
  the score moves. `--tool` now prints each finding's key.
- `octri mcp package download --target bundle|docker|worker`: the MCP Bundle
  (`--group` for one tool group) and the self-hosting Docker and Worker projects.
- `octri monitoring incidents` and `announcements`: write the public status
  page. Incidents take a timeline (`post`, `resolve`); both apply at once.
- `octri monitoring slos`: set and remove per-transaction targets, and see each
  one against the window (`--fail` exits 1 on a breach).
- `octri docs releases`: the API Studio's release history, read only.
- MCP tools for each. Reads: `octri_get_mcp_domain`, `octri_verify_mcp_domain`,
  `octri_list_mcp_installations`, `octri_list_mcp_connections`,
  `octri_list_mcp_audit`, `octri_get_mcp_changes`, `octri_get_mcp_outages`,
  `octri_get_mcp_quality`, `octri_list_incidents`, `octri_list_announcements`,
  `octri_list_slos` and `octri_list_docs_releases`. Writes anyone may run:
  `octri_restrict_mcp_installation` (only tightens limits),
  `octri_set_mcp_finding_ignored` and `octri_set_slo`. Behind
  `--allow-publish`: `octri_create_incident`, `octri_post_incident_update`,
  `octri_update_incident`, `octri_save_announcement` and
  `octri_set_mcp_domain`. Behind `--allow-delete`: `octri_remove_mcp_domain`,
  `octri_revoke_mcp_installation`, `octri_revoke_mcp_connection`,
  `octri_delete_incident`, `octri_delete_announcement` and `octri_delete_slo`.
  Creating an installation, replacing its credential, rotating its token and
  widening its access stay CLI and dashboard only.
- Security: `octri mcp serve` refuses any `project_id` or other `*_id` argument
  that is not a plain id. Before, an id such as `<project>/nav/publish#` turned
  an ungated tool's request into a gated one, such as publishing the docs nav
  without `--allow-publish` or rotating an installation token and handing the
  new token to the agent. The client also refuses any request path holding `#`
  or a `..` segment.
- Security: MCP tools never return the address of an installation with link
  access, since that address alone lets anyone use the stored credential. The
  CLI still prints it for the operator. A doc page slug is now encoded into its
  request path.

## 1.0.7

Commands, and matching MCP tools, for what Octri shipped since 1.0.6. All of
them run on a signed-in session (`octri auth login`); an API key is refused.

- `octri mcp permissions`, `usage`, `calls` and `package`: the project's own
  MCP server. Set a tool to `auto`, `confirm` or `off` and mark it destructive;
  the change reaches agents at once and never overwrites a teammate's publish.
  Read calls per tool and the live call feed. Download the npm package that
  ships the server under your name, or publish it to your linked npm account.
- `octri docs redirects`, `docs home` and `docs buttons`. Redirects and the home
  page are drafted and go live with `octri docs nav publish`; nav buttons apply
  on save, as in the API Studio.
- `octri docs components`: list, show, push and remove custom components. `push`
  creates or updates by name, so a folder of components can be pushed from CI.
- `octri docs endpoints`: draft new endpoints or mark existing ones for removal,
  then `publish` writes them into the spec as a new version.
- `octri webhooks`: create, update, test, inspect deliveries of, and delete
  project webhooks. The signing secret prints once, on create.
- `octri specs convert`: import a report exported from the spec converter, and
  download the report behind a converted spec.
- `octri github docs`: list the connected repo's MDX and Markdown, pull them to
  disk, and turn docs sync on push on or off.
- `octri sdk quickstart`: mark the endpoint every SDK README leads with.
- `octri sdk audit source`: the spec text the auditor scores, to a file or
  stdout.
- `octri sdk artifacts` prints each artifact's permanent share link.
- The MCP server gains 36 tools for the above, 69 in all.
- `--version 2.0.0` reaches the command that takes it (`sdk build`,
  `sdk settings set`, `lab run`, `mcp package publish`). It used to print the
  CLI's own version and exit, so only `--version=2.0.0` worked. A bare
  `octri --version` still prints the CLI's version. Publishing the MCP package needs
  `--allow-publish`; deleting a component or webhook needs `--allow-delete`.

The rest of what the API Studio's octri.json holds, from the command line.

- `octri docs nav set <file.json>`: draft the whole sidebar from a file, the
  same JSON `octri docs nav --json` prints. `docs nav` now counts each tab's
  folders.
- `octri docs theme`, `docs seo`, `docs socials`: show them, or `set key=value`.
  These apply on save. A theme or SEO key the API does not know is reported
  instead of passing as saved.
- `octri docs feedback on|off`, `octri docs playground set …` and
  `octri docs custom-code set …` (`css=@docs.css` reads the file).
- MCP tools for each: `octri_get_docs_nav`, `octri_set_docs_nav`,
  `octri_get_docs_settings`, `octri_set_docs_settings`, `octri_get_playground`,
  `octri_set_playground`, `octri_get_custom_code`, `octri_set_custom_code`, and
  `octri_publish_docs_nav` behind `--allow-publish`.
- `octri mcp package` shows the PyPI package beside the npm one, and which
  registry each release went to. `mcp package download --pypi` and
  `mcp package publish --pypi --yes` take the PyPI package, a command that
  connects to the hosted server. `octri_publish_mcp_package` takes
  `registry: "pypi"`.
- `octri mcp test` reports the credits a run used in place of model spend.
- `octri sdk quickstart set` works on a spec the size of GitHub's: an
  endpoint the SDK settings already list is used as typed instead of
  parsing the whole spec to find it.
- `octri sdk settings get --key` reads SDK settings keys (`quickstart`,
  `transforms`…), not only the top of the bundle.

## 1.0.6

- The CLI and `octri mcp serve` honour `HTTPS_PROXY`, `HTTP_PROXY` and
  `NO_PROXY` (either case). Node's built-in fetch ignores them unless
  `NODE_USE_ENV_PROXY=1` is set, and older Node releases (22.11, for one)
  ignore them even then, so a CI runner that only reaches the internet through
  a proxy timed out. Requests now go through undici's proxy agent whenever one
  of the proxy variables is set; without one nothing changes and undici is not
  loaded. Tested on Node 20.0, 20.20, 22.11, 22.23, 24.21 and 26.11.
- `server.json` lists `HTTPS_PROXY` and `NO_PROXY`, since MCP clients start
  servers with a minimal environment and rarely pass a shell's proxy through.
- Network errors name the cause (a refused connection, a DNS miss, a proxy's
  407) instead of a bare `fetch failed`.

## 1.0.5

- The MCP server's generated-file tools (`octri_list_generated_files`,
  `octri_read_generated_file`, `octri_diff_builds`, `octri_fetch_artifacts`)
  only accept ids the API issues and language ids, and never read outside the
  local artifact cache. A `build_id` such as `../../..` used to list and read any
  file your user could, `~/.octri/config.json` included, and an agent can be
  steered into sending one by text it has read.
- Signs in against the API's `__Host-` session cookies, and still works with
  APIs that send the older names.

## 1.0.4

- The MCP server (`octri mcp serve`) reports the CLI's real version in its
  handshake. It said `0.1.0` in every release, so MCP clients showed the wrong
  version. `octri --version` was already right, and both now read the same
  value from `package.json`.

## 1.0.3

- Listed in the official MCP Registry as `dev.octri/cli`. `package.json` carries
  the `mcpName` the registry checks ownership against, and `server.json`
  describes `octri mcp serve` and its environment variables for clients that
  install from the registry. No change to the CLI itself.

## 1.0.2

- Artifact extraction has a budget: 512 MB expanded, 20,000 entries, with zlib
  held to the same ceiling. A hostile or corrupt archive used to be able to
  fill the disk.
- `__proto__`, `constructor` and `prototype` are refused as profile names, and
  the profile map no longer inherits from `Object.prototype`.
- Plaintext HTTP to anything but this machine is refused, since every request
  carries a session JWT or an API key. Set `OCTRI_ALLOW_INSECURE_HTTP=1` for an
  internal proxy.

## 1.0.1

- Documentation pass over the command surface.

## 1.0.0

First public release.

- Specs, SDK builds, artifacts, docs, monitoring and lab runs from a terminal.
- An MCP server exposing the same surface to an agent.
