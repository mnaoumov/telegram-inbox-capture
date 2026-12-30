# AGENTS.md

Guidance for AI coding agents and humans working on this repository.

## Filing an issue (for AI agents and humans)

Open issues through the [issue forms](https://github.com/mnaoumov/telegram-inbox-capture/issues/new/choose), not as blank issues.

Filing from the CLI or the API (`gh issue create --body`, or an AI agent filing for you) skips the form, and `gh issue create --template` cannot load an issue form. In that case, open the matching form in [`.github/ISSUE_TEMPLATE/`](https://github.com/mnaoumov/telegram-inbox-capture/tree/HEAD/.github/ISSUE_TEMPLATE), copy every field as a `### <label>` heading in the form's order, and fill in each one. Always state the version you used and your operating system.

## Overview

A Node.js service that long-polls a Telegram bot and appends each message from an allowed user to a Markdown inbox note, saving its files beside the note, then deletes the message from the chat. The user documentation is [`README.md`](README.md).

## Commands

| Task             | Command                      |
| ---------------- | ---------------------------- |
| Run the service  | `node src/cli.ts`            |
| One poll round   | `node src/cli.ts --once`     |
| Dependency check | `npm run check:dependencies` |
| TypeScript check | `npm run build:compile`      |
| Lint             | `npm run lint`               |
| Lint (fix)       | `npm run lint:fix`           |
| Format           | `npm run format`             |
| Format (check)   | `npm run format:check`       |
| Spellcheck       | `npm run spellcheck`         |
| Markdown lint    | `npm run lint:md`            |
| Test             | `npm run test`               |
| Test (coverage)  | `npm run test:coverage`      |

## Architecture

- **`src/capture.ts`** — the capture itself, pure: parsing updates, entities to Markdown, the section template, the append rule, and `processUpdate`, which takes its Bot API, file system, clock and note format as parameters. All of its behavior is unit-tested in `src/capture.test.ts`.
- **`src/routes.ts`** — the routes: prefix matching, the note template and what to append under a route's heading. Pure; `src/routes.test.ts`.
- **`src/dates.ts`** — the date tokens and the `{{date:PATTERN}}` placeholder. Pure; `src/dates.test.ts`.
- **`src/config.ts`** — reads and checks the configuration file, fills in the defaults and resolves the paths (`~`, relative to the configuration file). Pure; `src/config.test.ts`.
- **`src/cli.ts`** — the poll loop: the real `fetch` calls, the file writes, the offset in `state.json`, the log, the backoff. Its integration test, `src/cli.integration.test.ts`, starts the real CLI with `--once` against a fake Bot API on 127.0.0.1.
- **`src/lock.ts`** — the one-instance lock: a file with the owner's pid and, on Linux and macOS, its start stamp, and whether that owner still runs. The process lookup is a parameter; `src/lock.test.ts`.
- **`src/transcription.ts`** — the voice transcription: the queue with its retries, and where a transcript goes in a note. Its command, file system and clock are parameters; `src/transcription.test.ts`. The CLI supplies the real command.
- **`src/redact.ts`** — keeps the bot token out of every log line and error.

## Design decisions

- **No runtime dependencies and no build step.** The service runs as `node src/cli.ts` through Node.js's own type stripping (Node.js 23.6+), so `tsconfig.json` sets `erasableSyntaxOnly` and the code avoids enums, namespaces and parameter properties. Node.js refuses to strip types inside `node_modules`, so publishing to npm would need a build step first.
- **The order per update is load-bearing**: files, then the section in one flushed append, then the saved offset, then the delete. A crash can write a section twice, never lose one. A failed download removes the files already saved for that update and throws, so the update is retried whole.
- **A message is deleted only when everything in it was saved** and it is younger than 48 hours (the Bot API's limit for deleting an incoming private message). Anything else stays in the chat, with a line in the note saying why.
- **A file is saved under a random 12-character name** and linked by its original name, so names never collide and the sender's file name never reaches the file system.
- **A note is only ever appended to**, a route's note too, so an editor holding it open never loses text. A route whose heading is no longer the last one of its level writes the heading again rather than inserting into the middle of the note.
- **The one exception is a transcript**, which goes above its audio link, where a typed text would be. The note is read and written back in one synchronous step after the command ends, in place and never by a rename, so a hard link keeps its file.
- **Transcription never blocks or loses a capture**: the audio is linked first, the voice waits in `transcriptions.json` (saved before the offset), and the poll loop starts the queue without waiting for it. Only `--once` waits.
- **A live pid does not hold the lock by itself**, because another process can have it now, above all after a reboot. What cannot be read counts as alive.
  - On Linux and macOS the lock's second line is the owner's start stamp, compared for equality only: the boot id and the start tick from `/proc` on Linux, the start time from `ps` on macOS. Never compare a Linux start time with the lock's own time: it is computed from the boot time, which moves when the clock is corrected. Never compare the process name there either: Node.js renames its main thread.
  - On Windows the process must have started before the lock file was written and run the same executable. There is no stamp, because reading one would start PowerShell on every start.
  - On any other system the pid alone decides.
  - The Windows lookup calls .NET from `powershell.exe`, not `Get-Process`, whose module may not load under a `PSModulePath` inherited from PowerShell 7.
- **No text of a message ever reaches the log.** An `execFile` error quotes the command's output, so only its exit code is kept.
- **A voice message has no caption, so its route comes from a window**: the prefix sent alone opens the route for `voiceWindowMinutes`, counted by message dates less the recording's length, so a backlog delivered late is routed the same. It lives in memory only, like the album routes.
- **A route never blocks a capture**: a template that cannot be read is logged and replaced by a plain title, and an unknown Templater tag is left in the note where it is seen.
- **An album is one message per file with the caption on one of them**, so the route of an album is remembered by `media_group_id`, in memory only. After a restart in the middle of an album, the rest of it goes to the inbox.
- **`null` means "no value"** throughout, as in the Bot API; the shared ESLint configuration already turns `unicorn/no-null` off. `camelcase` ignores properties because Bot API fields are snake_case.
- **ESLint is the shared `defineEslintConfigs()`** from `@mnaoumov/typescript-dev-toolkit/linters/eslint-config`, which also supplies the ESLint plugins, so none of them is a devDependency here. `scripts/eslint-config.ts` holds only `customConfigs`: the JSDoc / TSDoc rules for `src/`, the `unicorn` rules the shared floor (ES2022) turns off and this ES2025 / Node.js 23.6 project re-enables, and `getProjectConfigs()` — `camelcase`, `import-x/no-nodejs-modules` off for the whole project, and `no-console` / `unicorn/no-process-exit` off for `src/cli.ts`.
- **`lib` and `target` are `ES2025`** for the iterator helpers (`Iterator#toArray`), which Node.js 22+ ships.
- **An unknown configuration key is an error**, so a typo never silently falls back to a default.

## Testing

- `npm test` runs both projects in `scripts/vitest-config.ts`; every `src/**/*.test.ts` runs in `unit-tests`.
- The integration test spawns `node` several times per case, so its `describe` carries a 60 s timeout for a loaded machine.
- **CI** — `.github/workflows/ci.yml` runs the dependency check, compile, lint, format, spellcheck, markdown lint and tests on push and PR, and the tests again on macOS, whose lock lookup nothing else runs. The Windows-only tests run in no CI job, only on a Windows machine.

## Tooling

- Root config files are thin re-exports; the logic lives in `scripts/`. The script helpers and custom ESLint rules come from `@mnaoumov/typescript-dev-toolkit`, a dev dependency.
- **`check:dependencies` is the toolkit's `assertCleanDependencies`**: it fails on an npm audit advisory and on any npm warning during install, a blocked install script included. `allowScripts` in `package.json` denies the dprint and esbuild install scripts, because both tools run from their prebuilt platform packages. Decide a new one with `npm install-scripts approve|deny <pkg>`. An advisory or warning nothing here can fix goes in `dependency-check-exceptions.json` (`advisory` or `warning`, `reason`, `expires`).
- **`pinned-versions.json`** — every exact pin and advisory override in `package.json` has an entry with a `check`/`expect` pair saying when it can go. Today: `typescript` 6.0.3 and `overrides.katex`.
