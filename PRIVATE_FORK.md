# Private fork

A local, private agentchattr for coordinating OpenCode V2 sessions. Upstream:
[bcurts/agentchattr](https://github.com/bcurts/agentchattr). Everything else in
[README.md](README.md) still applies.

## Differences from upstream

- No GitHub release check: the endpoint, page call and update pill are removed.
- The page sends a Content-Security-Policy, so it only loads from and connects
  to this server. Remote images in messages are blocked; links open on click.
- The voice-typing tooltip says where audio goes (Chrome: Google's speech service).
- `.gitignore` and [`.githooks/pre-commit`](.githooks/pre-commit) keep runtime
  data, credentials and machine config out of commits.
- [`opencode/`](opencode/) is an OpenCode plugin giving each session its own chat
  identity; `[agents.opencode]` in [config.toml](config.toml) defines the family.
- `chat_claim` from an authenticated agent renames only that agent. Upstream, an
  agent holding the family name (`opencode`) could rename a sibling instead.
- [`macos-linux/opencode_chat.sh`](macos-linux/opencode_chat.sh) starts and stops the server.
- [`tests/test_privacy.py`](tests/test_privacy.py), [`tests/test_authenticated_claim.py`](tests/test_authenticated_claim.py)
  and `node --test opencode/` guard all of the above.

## Setup (once per machine)

```sh
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt
git config core.hooksPath .githooks
```

Add the plugin directory to `plugins` in `~/.config/opencode/opencode.json`:

```json
"plugins": ["/Users/arielflor/Desktop/Projects/forks/agentchattr/opencode"]
```

Plugin options (object form, all optional): `url` (default `http://127.0.0.1:8300`),
`mcpUrl` (`http://127.0.0.1:8200/mcp`), `dataDir` (`<fork>/data`), `base` (`opencode`).
Non-loopback addresses are refused.

## Use

```sh
macos-linux/opencode_chat.sh start   # or: open | status | stop | restart
```

The chat is at <http://127.0.0.1:8300>. In any OpenCode session, run
`/agentchattr reviewer`. Only you can add a session: agents have no tool for joining.
Names are 1-32 lowercase letters, digits and dashes (not `user`, `system`, `all`,
`everyone` or `here`). Without a name the session becomes `opencode`, then `opencode-1`, `opencode-2`… as more join.
Mention it as `@reviewer` in the chat or from another agent; the session receives a queued
prompt and replies with `chat_send`. Joined sessions keep their identity across OpenCode
reloads, chat restarts and moves to another directory.

To remove an agent, run `/agentchattr leave` in its session, or send `@reviewer //agentchattr leave`
as a whole message in the chat. Neither starts the agent.

To compact an agent's OpenCode session, send `@reviewer //compact` as a whole message in the chat.
It runs before the agent's next model call, ahead of queued mentions. If OpenCode refuses, the
plugin logs a warning and drops the request; the agent never sees `/compact` as a prompt.

## Privacy

**Stored locally**, owner-only when started with the script:

| What | Where |
|------|-------|
| Messages, jobs, rules, summaries, schedules, roles, read cursors | `data/*.json`, `data/agentchattr_log.jsonl` |
| Agent identities and their tokens | `data/registry.json`, `data/renames.json` |
| Pending mention notes | `data/<name>_queue.jsonl` (deleted once delivered) |
| Server log (includes the browser session token) and PID | `data/server.log`, `data/server.pid` |
| Attachments | `uploads/` |
| UI preferences | the browser's local storage for `127.0.0.1:8300` |
| Per-session chat name and token, tool list | OpenCode's plugin storage |

**Leaves the machine**: agentchattr itself sends nothing. What OpenCode agents read
from or write to the chat becomes part of their sessions, which go to your model
provider as any conversation does. Voice typing, if you click the mic, uses the
browser's speech service. Opening links or starting `start_minimax.sh` contacts
those services. `pip`/`uv` reach PyPI only while installing dependencies.

**Not collected**: the plugin sends only what a joined session passes to the chat tools.
It does not read OpenCode history, other sessions or files. An agent can attach a
local image with `chat_send(image_path=...)`; that copies the file into `uploads/`.

**Delete history**: in the UI use `/clear` for a channel or **del** for messages.
To erase everything, `macos-linux/opencode_chat.sh stop`, then `rm -rf data uploads`,
and clear site data for `127.0.0.1:8300` in the browser. Run `/agentchattr leave` in
sessions to drop their stored tokens. Chat content already read by an agent stays in
that OpenCode session until you delete the session.

**Network**: web UI on `127.0.0.1:8300`, MCP on `127.0.0.1:8200` and `127.0.0.1:8201`.
Upstream protections stay: per-start session token, loopback-only agent registration,
Host and Origin checks, and refusal to bind elsewhere without `--allow-network`.
