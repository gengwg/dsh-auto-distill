# dsh-auto-distill

Turns finished [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) sessions into short notes you can check: decisions, preferences, causes and lessons, each with the sentence it came from.

Agents save a memory only when they think of it, so most sessions leave nothing behind. This plugin waits until a session has been quiet for 30 minutes, reads what was said since the last time with a background model call, and writes the result to a daily review file. If you use [Engram](https://github.com/Gentleman-Programming/engram), it can save the memories there too, where your other coding agents can read them.

```markdown
## Fix the settings parser (my-app)

- **Parser uses tabs** [decision] The parser uses tabs because the vendor tool breaks on spaces.
  > Always use tabs in the parser because the vendor tool breaks on spaces

  Saved to Engram. To remove it: `engram delete 42`
```

## Install

Needs DSH `>=0.3.0-rc.4` (Node `>=24.22.3`).

```sh
dsh plugin --profile web add dsh-auto-distill
```

Restart dsh. Type `/distill` in any session to run it at once instead of waiting.

## Settings

| Setting | Default | |
|---|---|---|
| `autoSave` | `false` | Save memories to Engram as well as the review file |
| `engram` | `engram` | Engram executable: a name on `PATH` or a path |
| `reviewDir` | `$DSH_HOME/auto-distill/reviews` | Folder for the daily review file |
| `idleMinutes` | `30` | How long a session must be quiet first |
| `minUserMessages` | `3` | Shorter sessions are left alone (`/distill` ignores this) |
| `maxCallsPerDay` | `20` | Model calls per day across all sessions; the rest waits until tomorrow |
| `provider`, `model` | the session's own | Set both to use a cheaper model |

To turn on Engram, put this in the profile's `cordis.patch.yml`. A `config` block replaces the whole block, so list every setting you change:

```yaml
- id: dsh-auto-distill
  config:
    autoSave: true
```

## What to know before you use it

- **What is sent:** your messages and the assistant's answers from that session, to the model provider the session already uses (or the one you set). Tool output and reasoning are left out. Common credential formats are replaced with `[redacted]` first; no pattern list catches everything.
- **What the quote proves:** that the words are in the session, not that the note reads them correctly. A note whose quote is not found word for word is dropped, and a `preference` must quote you, not the assistant. Notes saved to Engram say "unreviewed" and carry the org `dsh-auto-distill`.
- **Cost:** usually one call per finished session, at the lowest reasoning effort the model offers. These calls do not show up in the session's usage.
- **Closing dsh is fine:** waiting sessions are picked up within a few minutes of the next start, by whichever dsh process gets there first. If dsh dies in the middle of a turn, that session is read a day later.
- **Failures:** when a model does not answer, all sessions that use it wait, 30 minutes at first and up to 12 hours later on. After two weeks of that their messages are skipped. Messages the model itself cannot handle in three tries are skipped as well. The review file lists everything that was skipped.
- **Engram and `ps`:** notes are passed to Engram as command-line arguments, so other users on the same machine could see them for a moment.
- **Long sessions** are read in parts. A single message over 6,000 characters is shortened to its start and end.
- Subagent sessions are skipped.

## OpenCode

The `opencode` folder is the same plugin for [OpenCode](https://github.com/anomalyco/opencode) 2.x (tested with 2.6.7). Clone this repository and add the folder to your global `~/.config/opencode/opencode.json`. Do not add it to a single project: OpenCode runs all projects in one server, so one project's settings would be used for the others too. This example also turns on saving to Engram:

```json
{
  "plugins": [
    { "package": "/path/to/dsh-auto-distill/opencode", "options": { "autoSave": true } }
  ]
}
```

It takes the same settings, except that `model` is one value, `provider/model`. Other differences:

- There is no `/distill` command, and calls use the model's default reasoning effort.
- Its files are in `~/.local/state/opencode-auto-distill`, including `problems.log`, because OpenCode does not show a plugin's errors.
- After a compaction, OpenCode returns only the summary of the earlier messages, so that is what gets read.
- Notes in Engram carry the org `opencode-auto-distill`.

## Development

```sh
npm install
npm test
```

MIT
