# Telegram Inbox Capture

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-ffdd00?logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/mnaoumov) [![CI](https://img.shields.io/github/actions/workflow/status/mnaoumov/telegram-inbox-capture/ci.yml?branch=main&label=CI)](https://github.com/mnaoumov/telegram-inbox-capture/actions/workflows/ci.yml) [![License](https://img.shields.io/github/license/mnaoumov/telegram-inbox-capture)](https://github.com/mnaoumov/telegram-inbox-capture/blob/main/LICENSE)

Send a note, a link, a photo or a file to your own Telegram bot from any device, and find it in a Markdown inbox note on your computer, with the files saved beside it. Each message is deleted from the chat once it is written, so an empty chat means everything landed.

It is a small Node.js service with no runtime dependencies. It runs whether or not your note app is open, so it suits an [Obsidian](https://obsidian.md/) vault, a Logseq graph, or any folder of Markdown files.

![A message sent to the bot becomes a dated section in the inbox note, and its file is saved in the files folder](docs/flow.svg)

## What it does

1. Long-polls the Telegram Bot API for messages to your bot.
2. Accepts messages only from the user ids you list, and only in a private chat with the bot. Anything else stays in the chat and is logged.
3. Appends one section per message to the inbox note, in one flushed write: a dated heading, the text as Markdown (bold, italic, strikethrough, underline, code, code blocks, named links, quotes), then one relative link per file.
4. Saves photos, documents, videos, audio, voice messages and animations into the files folder, each under a random 12-character name, linked by its original name.
5. Deletes the message from the chat.

A message can also go to another note, such as today's daily note, when it opens with a prefix you choose. See [Routes](#routes). A voice message can get its text beside its audio, from a speech recognizer of your choice. See [Voice messages](#voice-messages).

Some messages stay in the chat, on purpose, with a line in the note saying why:

- a file over the Bot API's 20 MB download limit;
- a kind of message it does not save (sticker, location, contact, poll and the like);
- a message older than 48 hours, which a bot cannot delete.

## Requirements

- [Node.js](https://nodejs.org/) 23.6 or later. The service is TypeScript, run directly by Node.js, so there is no build step.
- A Telegram bot of your own. Create one with [@BotFather](https://t.me/BotFather) and keep its token.
- Your numeric Telegram user id. [@userinfobot](https://t.me/userinfobot) tells you yours.

## Install

```bash
git clone https://github.com/mnaoumov/telegram-inbox-capture.git
cd telegram-inbox-capture
```

The service itself needs no `npm install`: it uses only Node.js built-ins. Run `npm install` only to work on the code.

## Configure

1. Save the bot token, alone, in a file only you can read, for example `~/.config/telegram-inbox-capture/bot-token`.
2. Write the configuration file, by default `~/.config/telegram-inbox-capture/config.json`:

   ```json
   {
     "allowedUserIds": [123456789],
     "inboxDirectory": "~/Notes/Inbox"
   }
   ```

3. Send the bot a message, then check the setup with one round: `node src/cli.ts --once`. The message lands in `~/Notes/Inbox/Telegram.md`.

A fuller example is [`examples/config.json`](examples/config.json).

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `allowedUserIds` | required | The numeric Telegram user ids allowed to write to the inbox. |
| `inboxDirectory` | required | The folder the inbox note is written to. |
| `noteName` | `Telegram.md` | The inbox note's file name. |
| `filesDirectory` | `telegram-files` | The folder files are saved to, relative to the note's folder, so the links in the note stay relative. |
| `botTokenFile` | `bot-token` | The file holding the bot token. |
| `noteHeader` | `# Telegram` and two blank lines | The text a new note starts with. |
| `sectionTemplate` | `## {{date}}`, a blank line, `{{text}}`, a blank line, `{{files}}` | One section. `{{text}}` and `{{files}}` are required; `{{date}}` is optional. |
| `sectionDelimiter` | a blank line, `***`, a blank line | What goes between two sections. |
| `dateFormat` | `YYYY-MM-DD HH-mm-ss` | The `{{date}}` format, in local time, with the tokens `YYYY`, `MM`, `DD`, `HH`, `mm`, `ss` and `Z` (the offset from UTC, such as `-06:00`). |
| `routes` | none | Prefixes that send a message to another note. See [Routes](#routes). |
| `transcription` | none | The command that turns a voice message into text. See [Voice messages](#voice-messages). |
| `stateDirectory` | see below | Where the offset, the lock and the log live. |
| `apiBase` | `https://api.telegram.org` | The Bot API server, for a [local Bot API server](https://github.com/tdlib/telegram-bot-api). |

Paths may start with `~` for your home folder, and a relative path is relative to the configuration file's folder. An unknown setting is an error, so a typo never passes silently.

The configuration file is `--config <path>`, else the `TELEGRAM_INBOX_CAPTURE_CONFIG` variable, else `telegram-inbox-capture/config.json` under `XDG_CONFIG_HOME` or `~/.config`.

The state folder holds `state.json` (the update offset), `capture.lock` (one instance at a time), `capture.log` (rotated at 1 MB) and `transcriptions.json` (the voice messages waiting for their text). It defaults to `%LOCALAPPDATA%\telegram-inbox-capture` on Windows, and to `telegram-inbox-capture` under `XDG_STATE_HOME` or `~/.local/state` elsewhere.

### Routes

A route sends a message to a note other than the inbox when its first word is one of the route's prefixes. The prefix is stripped. This one keeps a diary: `d Slept well` goes to today's note.

```json
{
  "allowedUserIds": [123456789],
  "inboxDirectory": "~/Notes/Inbox",
  "routes": [
    {
      "prefixes": ["d", "diary"],
      "note": "~/Notes/Diary/{{date:YYYY}}/{{date:YYYY-MM-DD}}.md",
      "heading": "## Log",
      "filesDirectory": "attachments/{{date:YYYY-MM-DD}}",
      "embedImages": true
    }
  ]
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `prefixes` | required | The first words that choose this route, one word each. Case does not matter, since a phone capitalizes the first word. |
| `note` | required | The note's path. `{{date:PATTERN}}` is the message date, with the tokens of `dateFormat`. |
| `heading` | none | The heading line to write under, such as `## Log`. It is added at the end of the note when the note does not already end in that section. |
| `filesDirectory` | `telegram-files` | The folder files are saved to, relative to the note's folder. It may hold `{{date:PATTERN}}`. |
| `embedImages` | `false` | Show images in the note (`![name](...)`) instead of linking them. |
| `noteTemplateFile` | none | The template a missing note is made from. Without one, the note starts with its name as the title. |
| `sectionTemplate` | `**{{date}}**`, a blank line, `{{text}}`, a blank line, `{{files}}` | One message. An empty `{{text}}` or `{{files}}` leaves no blank lines behind. |
| `dateFormat` | `HH:mm` | The `{{date}}` format of a message. |
| `voiceWindowMinutes` | none | For how many minutes the prefix, sent alone, sends voice messages to this route. See [Voice messages](#voice-messages). |

In a template, `{{title}}` is the note's name and `{{date:PATTERN}}` is the current time. An Obsidian [Templater](https://github.com/SilentVoid13/Templater) template works too, within limits:

- `tp.file.title` and `tp.date.now("PATTERN")` are resolved;
- the note starts with what is above `tp.file.cursor()`, so prompts below it are left out;
- a script block (`<%* ... %>`) is dropped, not run;
- any other tag is kept as it is.

Every photo of an album follows the one that carries the caption. A message that is only the prefix goes to the inbox, unless the route sets `voiceWindowMinutes`.

### Voice messages

A voice message is saved and linked like any other file. Two settings do more with it:

```json
{
  "allowedUserIds": [123456789],
  "inboxDirectory": "~/Notes/Inbox",
  "transcription": {
    "command": ["~/bin/transcribe", "--language", "en"],
    "timeoutMinutes": 30
  },
  "routes": [
    {
      "prefixes": ["d", "diary"],
      "note": "~/Notes/Diary/{{date:YYYY-MM-DD}}.md",
      "voiceWindowMinutes": 10
    }
  ]
}
```

**A route for voice messages.** Telegram sends a recorded voice message with no caption, so it cannot carry a prefix. With `voiceWindowMinutes`, send the prefix alone, then record: every voice message whose recording starts within those minutes goes to that route. The prefix message itself is deleted and not written. A voice message outside the window goes to the inbox. The window is kept in memory, so a restart of the service closes it, and with `--once` it lasts for that round only.

**The text of a voice message.** `transcription.command` is a program and its arguments, and the audio file's path is added as the last one. Whatever the program prints to stdout, in UTF-8, is written above the audio link. Any speech recognizer works, for example a small script around [Whisper](https://github.com/openai/whisper), so the audio can stay on your computer.

- The audio is saved, linked and cleared from the chat first, and the text follows when it is ready. Other messages are captured meanwhile.
- A command that prints nothing leaves the audio on its own. One that exits with an error, or runs longer than `timeoutMinutes` (30 by default), is tried again after 1 minute, 10 minutes, 1 hour and 6 hours, then given up.
- The log never holds the text, so a failure is logged with the exit code only. Run the command by hand on the saved file to see why it fails.
- The program must be an executable. On Windows, that rules out a `.cmd` file; name the program it runs instead.
- A part that starts with `~/` is resolved from your home folder. Nothing else in the command is, not even a relative path, so give a full path or the name of a program on `PATH`.
- At the time limit only the program itself is ended. A script that starts the recognizer should run it with `exec`, or end it by itself before the limit, or the recognizer keeps running.

## Usage

```text
node src/cli.ts [--config <path>] [--once]
```

- Without `--once`, the service polls until it is stopped.
- `--once` polls once without waiting, captures what is there, and exits.

Exit codes: 0 after `--once`, or when another instance already holds the lock; 1 when `--once` hit a failure; 2 for a configuration error (no configuration, no token, or a token Telegram refuses). The token is never printed.

Only one program may poll a bot at a time. If the log says `HTTP 409`, another client uses the same token: stop it, or give this service its own bot.

## Run it in the background

Run the service at logon and restart it when it stops. Starting a second copy is harmless, since it exits at once while the first holds the lock, so a scheduler that starts it every few minutes works as a watchdog.

### Windows

Use Task Scheduler. [`headless-run`](https://github.com/mnaoumov/headless-run) starts it without a console window and reports its exit code:

```powershell
$node = (Get-Command node.exe).Source
$cli = "$HOME\telegram-inbox-capture\src\cli.ts"
$action = New-ScheduledTaskAction -Execute "$HOME\scoop\apps\headless-run\current\headless-run.exe" -Argument "-- `"$node`" `"$cli`""
$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Days 3650) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName 'Telegram Inbox Capture' -Action $action -Trigger @($logon, $repeat) -Settings $settings
```

### Linux

Use a systemd user service. Copy [`examples/telegram-inbox-capture.service`](examples/telegram-inbox-capture.service) to `~/.config/systemd/user/`, adjust the paths, then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now telegram-inbox-capture
journalctl --user -u telegram-inbox-capture -f
```

Run `loginctl enable-linger "$USER"` if it should run while you are logged out.

### macOS

Use a launchd agent. Copy [`examples/com.github.mnaoumov.telegram-inbox-capture.plist`](examples/com.github.mnaoumov.telegram-inbox-capture.plist) to `~/Library/LaunchAgents/`, adjust the paths, then:

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.github.mnaoumov.telegram-inbox-capture.plist
```

## Known limits

- Telegram keeps an undelivered update for 24 hours. A computer that is off for longer loses what was sent meanwhile; the log then has a `gap:` line.
- A crash between writing a section and saving the offset writes that section again on the next start. Nothing is ever lost that way.
- Times are your computer's local time. Set `TZ` for the service to use another zone.

## See also

| Tool | Features | How `Telegram Inbox Capture` differs |
| --- | --- | --- |
| [`Flowtaker Inbox`](https://community.obsidian.md/plugins/flowtaker-inbox) | Obsidian plugin; runs the bot inside Obsidian; polls every 30 seconds; creates files in the vault | Same goal; runs outside any note app, so capture works while Obsidian is closed; appends to one note; deletes captured messages |
| [`Telegram Inbox`](https://community.obsidian.md/plugins/telegram-inbox) | Obsidian plugin; adds messages from a bot to the daily note | Same goal, with daily notes by prefix; runs outside Obsidian; saves files; deletes captured messages |
| [`Telegram Sync`](https://community.obsidian.md/plugins/telegram-sync) | Obsidian plugin; saves messages as separate notes or appends them to a note | Same goal, outside Obsidian, so capture works while Obsidian is closed; omits: one note per message |
| [`telejournal`](https://github.com/hugobatista/telejournal) | Python bot; journals private messages into daily notes; local vault, GitHub, OneDrive or Google Drive storage | Same goal; one inbox note, with daily notes by prefix; local folder only; no Python needed |
| [`tg2obsidian`](https://github.com/dimonier/tg2obsidian) | Python bot; pulls new messages from a Telegram chat or group into an Obsidian vault on the local machine | Same goal; no Python needed; one inbox note with the files beside it; deletes captured messages |

Last searched for similar tools on 2026-11-30.

## Changelog

All notable changes to this project will be documented in the [CHANGELOG](./CHANGELOG.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Support

<!-- markdownlint-disable MD033 -->

<a href="https://www.buymeacoffee.com/mnaoumov" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="60" width="217"></a>

<!-- markdownlint-enable MD033 -->

### Filing an issue (for AI agents and humans)

Open issues through the [issue forms](https://github.com/mnaoumov/telegram-inbox-capture/issues/new/choose), not as blank issues.

Filing from the CLI or the API (`gh issue create --body`, or an AI agent filing for you) skips the form, and `gh issue create --template` cannot load an issue form. In that case, open the matching form in [`.github/ISSUE_TEMPLATE/`](https://github.com/mnaoumov/telegram-inbox-capture/tree/HEAD/.github/ISSUE_TEMPLATE), copy every field as a `### <label>` heading in the form's order, and fill in each one. Always state the version you used and your operating system.

## License

[MIT](LICENSE)
