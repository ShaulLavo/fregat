# Run Markdown conformance and benchmark checks

Install the checkout's dependencies and build its workspace libraries:

```sh
bun install --frozen-lockfile
bun run build:workspaces
```

## Conformance suite

Run the surviving single-engine conformance and runtime boundary checks:

```sh
bun run markdown:check
```

`markdown:check` runs:

- `packages/markdown` conformance (`qualification-candidate`, `parser-contract`, `session-edits`, `definition-session`, `markdown-lifecycle`, and `session-fuzz`), covering CommonMark 652, GFM 672, the CHAT grammar, the 102 owned fixtures, effect-owned session lifecycle/disposal, and 8,320 deterministic arbitrary-edit fuzz revisions.
- `apps/web` browser conformance (`qualification-semantics`, `qualification-production`, `qualification-state`, and `qualification-stream`) in Chromium, covering the 102 completed fixtures, shared chat and workbench `MarkdownRuntimeProvider` loading/retry/scroll preservation, extension stages, and 32 streaming stories.

Run the full package suite (including the 183-message and 497-document published regression corpora):

```sh
bun run --cwd packages/markdown test
```

## Repeatable browser benchmark

Run the single-engine browser benchmark suite in Chromium:

```sh
bun run markdown:bench
```

Set `VITEST_BROWSER_PORT` and `VITEST_BROWSER_FILE_SERVER_PORT` to explicit free ports when running locally alongside other browser suites.

## Nightly and cross-browser checks

`.github/workflows/markdown-chat.yml` runs `bun run markdown:check` on pull requests and `main` pushes touching Markdown or its runtime boundary, and runs Chromium visual/layout (`qualification.browser.tsx`, `qualification-layout.browser.tsx`), WebKit semantics/layout (`--mode webkit qualification-semantics.browser.tsx qualification-layout.browser.tsx`), and `bun run markdown:bench` on the daily schedule and manual dispatch.
