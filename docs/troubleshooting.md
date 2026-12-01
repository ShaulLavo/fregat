# Troubleshooting

Fixes for the failures a new checkout hits most often. Each entry quotes the message you see. If yours is not here, read the server's structured logs first with `bun run logs --since 5m`. The command reads `logs/` in your checkout, or the directory in `OBSERVABILITY_DIR`.

## `Cannot find module '@shaulavo/hotkeys'` when starting the dev server

Hotkeys, Singapore, and Ghostty come from pinned release packages. Install the dependencies, build Fregat's UI and utility packages, then start the app:

```sh
bun install --frozen-lockfile
bun run build:workspaces
bun run dev
```

Rebuild after changing Fregat's UI or utility sources. To develop a standalone package alongside Fregat, follow [Local package checkouts](local-package-checkouts.md).

## `Port 5173 is in use` or `Port 3001 is in use`

The dev server binds fixed ports so the origin allowlist stays exact: 5173 for the web app and 3001 for the API. Stop the process the message names, then run the command again. To use other ports, set `WEB_PORT` and `PORT` in `.env`.

If the message says the port belongs to a shared dev server route, Mesh holds it. Open the app on that port, or run `bun run dev:unserve` to free the ports for a private `bun run dev`.

## `bun run dev` opens a desktop window and you want only the browser

`bun run dev` starts the web app, the server and the desktop launcher. On macOS the launcher opens a native window. To run only the web app and the server, use:

```sh
bun run dev:web
```

## `Claude Code (claude) is not installed or not on PATH`

The server runs the `claude` or `codex` command from its own environment. Install the CLI ([Claude Code](https://code.claude.com/docs/en/setup), [Codex](https://developers.openai.com/codex/cli/)) and make sure the shell that starts `bun run dev` finds it. For Codex the message reads `Codex CLI (codex) is not installed or not on PATH`.

## `Claude Code is not signed in` or `Codex CLI is not authenticated`

Fregat uses your own CLI login. For Claude Code, sign in from the provider menu in the app, or run `claude auth login`. For Codex, run `codex login`, then try again.

## A phone or second computer shows a pairing screen

Any browser that is not on the machine itself pairs before it gets access. Make a code on the machine, or on a device that is already paired, under Settings › Machines › Pair a device. On the machine you can also run `bun run pair`. A code works once and expires after 5 minutes. [Remote access](remote-access.md) covers getting the server to another device, and the [development guide](development.md#pairing-another-device) covers pairing and reverse proxies. A `403` with `This app address cannot access the machine` means the page's origin is missing from `SERVER_ALLOWED_ORIGINS`.

## Terminals vanished after a server restart

On Linux the terminal host keeps shells running and the new server replays their output. The host exits after 30 seconds with no shell and no client. On macOS the host runs as a detached process, and restart recovery there has not been verified. See [terminal host](terminal-host.md).

## Upgrading from a build with cross-file settings journals

Current builds save `settings.json` and `secrets.json` independently with single-file atomic renames and carry no cross-file transaction journal or legacy recovery reader. Installed `settings.json` and `secrets.json` files stay in place with no value migration.

Before switching an existing `PLATFORM_HOME` (default `~/.platform`) from an older build that used `.secrets.json.settings-transaction.json` journals:

1. **Stop the old server cleanly and settle any pending journal on the old build.** Boot the old build once against the target `PLATFORM_HOME` (and any workspace root whose `.platform/settings.json` was being edited) so its startup recovery finishes or rolls back `.secrets.json.settings-transaction.json`. If startup fails with `settings.TRANSACTION_RECOVERY_CONFLICT` or `settings.TRANSACTION_RECOVERY_INVALID`, stop the upgrade and resolve the conflict using the old build before continuing.
2. **Detect any remaining journals, stages, or backups before starting the new build.** Check `PLATFORM_HOME` (and any `<workspace>/.platform/` directory) for leftover artifacts from interrupted old-build writes:

```sh
STATE_HOME="${PLATFORM_HOME:-$HOME/.platform}"
find "$STATE_HOME" -maxdepth 1 \( \
  -name '.*.settings-transaction.json' -o \
  -name '.*.settings-transaction.json.*.tmp' -o \
  -name '.settings.json.*.stage' -o \
  -name '.settings.json.*.backup' -o \
  -name '.secrets.json.*.stage' -o \
  -name '.secrets.json.*.backup' \
\) -print
```

3. **Proceed only when the check prints nothing.** If any journal, stage, or backup file appears, inspect it and finish recovery on the old build (or remove confirmed dead pre-journal orphan `.stage` / `.backup` files after verifying `settings.json` and `secrets.json` contain the expected contents). Verify `secrets.json` keeps mode `0600`, then start the new build.
