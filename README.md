# <img src="./registry/ollama-acp/icon.svg" alt="" width="32" height="32"> Ollama Agent

A local, ACP-native coding agent for IntelliJ IDEA / JetBrains AI Assistant backed by Ollama.

It is deliberately **not chat-only**. The agent loop can:

- inspect workspace files through ACP `fs/read_text_file`
- edit/create files through ACP `fs/write_text_file`
- run builds, tests, git, grep/rg, package-manager commands through ACP terminals
- ask IntelliJ for permission before edits/commands
- stream agent messages, thoughts, and tool-call status into the IDE
- keep the IDE's thinking shimmer above the input visible while the agent works (progress heartbeat, tunable via `OLLAMA_PROGRESS_HEARTBEAT_MS`)
- expose **Agent** and **Plan** session modes
- use a local Ollama model with function/tool calling
- resume saved conversations after an agent or IDE restart
- keep context sized to the selected model: options are labeled by size and auto-clamped to the model's max context

## Requirements

- Node.js 20+
- Ollama running locally at `http://127.0.0.1:11434`
- a tool-capable coding model. `qwen3-coder` is a good starting point.
- IntelliJ IDEA with ACP support in AI Assistant

Ollama's local API does not require authentication. For remote/authenticated servers, a Bearer token can be configured at setup. Ollama supports tool calling and multi-turn agent loops through `/api/chat`. See the official docs for the API and tool-calling behavior.

## Install from npm

Run Ollama Agent with `npx` or install it globally with `npm install -g ollama-acp`.

```bash
npx ollama-acp
```

When a JetBrains IDE with ACP support asks for the agent command, use:

```text
npx ollama-acp@latest
```

The first run through the IDE's authentication flow launches an interactive terminal setup where you can configure the Ollama server URL and an optional API key. You can also run the same setup manually:

```bash
npx ollama-acp --setup
```

## Build from source

```bash
npm install
npm run build
```

Try the agent directly:

```bash
OLLAMA_MODEL=qwen3-coder npm start
```

ACP uses stdin/stdout for JSON-RPC, so **do not print logs to stdout**. If you add logging, use stderr.

## IntelliJ / JetBrains setup

JetBrains AI Assistant supports external ACP agents. Add a custom ACP agent and point it at the built launcher:

**Command**

```text
node /absolute/path/to/ollama-acp/dist/index.js
```

Environment variables:

```text
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_MODEL=qwen3-coder
MAX_AGENT_STEPS=40
```

The agent retries an interrupted model step up to twice. Three consecutive identical tool failures stop the turn and point you to the last result. A chat stream times out after three minutes without a chunk. Terminal commands have a two-minute wait limit. Large tool results are shortened before entering the model context.

If the IDE reports that file access is unimplemented, the agent can read and write files directly inside the workspace. The existing edit permissions still apply. Direct access skips symlinks and sees only saved file contents.

Working shimmer: while a turn is in flight, the agent sends a progress heartbeat on a timer so the IDE keeps its thinking shimmer above the input visible even during long tool calls or silent model thinking. The heartbeat interval in milliseconds can be tuned with `OLLAMA_PROGRESS_HEARTBEAT_MS` (default `4000`, minimum `1000`).

Optional environment variable for remote/authenticated Ollama servers:

```text
OLLAMA_API_KEY=
```

The API key, when set, is sent as a `Bearer` token on every request. It can also be stored via the terminal setup (`--setup`) in `~/.ollama-acp/state.json` instead of an environment variable.

The exact UI location for adding a custom ACP agent can vary by JetBrains release. ACP is the integration layer; this process is the agent, while IntelliJ remains the client that owns files, terminals, permissions, and presentation.

### Reopening a chat

The agent saves each session locally in `~/.ollama-acp/sessions/` when a prompt starts, before a batch of tool calls, after each result, and when the turn ends or the mode changes. If the IDE closes during a tool call, the agent keeps earlier results and marks unconfirmed calls as interrupted. Ask it to continue when you reopen the chat. It will have instructions to verify uncertain changes before retrying. Reopen the chat in the same workspace. ACP `session/load` replays the conversation text, while `session/resume` restores context for clients that already display the chat. Both restore Agent or Plan mode and ask again for tool approvals.

Session files contain plaintext prompts, replies, and model context, which can include file contents and tool results. To clear a session, stop the agent and delete its JSON file. Earlier versions kept conversations in memory. If a saved chat has no local history, the agent can reconnect but will need you to restate the task.

## Modes

### Agent

Autonomous mode. The model is instructed to inspect, edit, run commands, test, and iterate. File writes and command execution go through IntelliJ's ACP permission flow.

### Plan

Read-only mode. File writes are rejected, and only clearly read-oriented commands are allowed. Use this to make the agent produce an implementation plan before switching to Agent mode.

## Configuration

Live agent settings appear in the IDE's agent configuration panel as ACP config options. Changes apply immediately and persist to `~/.ollama-acp/state.json`:

- **Ollama Model** — choose from the models the current server reports.
- **Ollama URL** — switch between saved server URLs, or pick "Add new URL..." to type a new one.
- **Thinking / Reasoning** — enable or disable reasoning tokens. Automatically disabled when the selected model reports no thinking support.
- **Context Size** — the `num_ctx` sent with each request. Options are labeled by size: `Very small (4k)`, `Small (8k)`, `Medium (16k)`, `Large (32k)`, `Very large (64k)`, `Extra large (128k)`.

The context size stays in sync with the selected model in real time. On every session, model switch, or connection retry, the agent reads the model's maximum context length (`context_length` from Ollama's `/api/show`, reported in `_meta.maxContext`), hides options above that limit, and automatically clamps the active context size down to the model's max — so a small model is never asked to run an oversized context window.

## SonarQube Cloud

The **SonarQube Cloud** workflow scans TypeScript code on pushes to `main`, same-repository pull requests and manual runs. Fork pull requests skip the job. Without a token, the workflow posts a setup notice and skips analysis.

1. [Import the GitHub repository](https://docs.sonarsource.com/sonarqube-cloud/getting-started/github) as a public project in the `chirag-ji` organization on `https://sonarcloud.io`. Confirm the project key is `chirag-ji_ollama-acp` or update `sonar-project.properties` to match the assigned key.
2. Under **Administration → Analysis Method**, disable automatic analysis and select GitHub Actions. Store the analysis token as the GitHub Actions repository secret `SONAR_TOKEN`.
3. Run **Actions → SonarQube Cloud → Run workflow** on `main` and check the [project dashboard](https://sonarcloud.io/project/overview?id=chirag-ji_ollama-acp).

Run `npm run test:coverage` locally to build the CLI and generate `coverage/lcov.info` without uploading anything.

## Automatic releases

The **Publish to npm** workflow runs when you publish a stable GitHub Release. Merging into `main`, pushing a tag, saving a draft, or publishing a pre-release does not publish to npm.

### One-time setup

1. In [npm package settings](https://www.npmjs.com/package/ollama-acp/access), configure [trusted publishing](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions. Use owner `chirag-ji`, repository `ollama-acp`, workflow filename `publish.yml`, and no environment. This uses GitHub OIDC. The workflow also supports an existing `NPM_TOKEN` secret with unattended publish permission.
2. Keep the GitHub fork `chirag-ji/registry`. Add `ACP_REGISTRY_TOKEN` under [Actions secrets](https://github.com/chirag-ji/ollama-acp/settings/secrets/actions). Use a token that can write to the fork and open and edit pull requests on `agentclientprotocol/registry` as `chirag-ji`. A classic token with [public_repo](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) can do this but grants broad access to public repositories. The built-in workflow token is scoped to this project.
3. Protect the workflow and release scripts with code review. The registry credential is provided only to the registry step after npm verification.

### Release behavior

- After CI passes, open [New release](https://github.com/chirag-ji/ollama-acp/releases/new), target `main`, and create a tag such as `v0.1.3` above npm's current version. Leave **Set as a pre-release** unchecked and click **Publish release**.
- The workflow uses the tag version (`v0.1.3` or `0.1.3` becomes `0.1.3`) for npm and the ACP registry. It updates version files only in the temporary checkout.
- It builds, type-checks, runs tests, installs the packaged CLI, and publishes the tested tarball. The package records the source SHA as `releaseCommit`. Rerunning the same release checks the existing release. An older commit cannot supersede a newer release.
- After the public npm download matches the tested tarball, the workflow updates the open Ollama Agent registry PR, preserving other manifest edits. If none is open, it creates a PR from the fork unless upstream already has that version or a newer one. Registry maintainers control merging.
- If only registry sync fails, fix the credentials or conflict and use **Re-run failed jobs**. If npm is still processing a release, wait until it is public before retrying. To preview packaging locally, run `npm run release:preview`.

## Architecture

```text
IntelliJ IDEA / AI Assistant
        |
        | ACP / JSON-RPC over stdio
        v
Ollama Agent (ollama-acp)
        |
        +-- ACP session + permission + tool-call updates
        |
        +-- Agent loop
        |     |
        |     +-- read_file  -> IntelliJ fs/read_text_file
        |     +-- write_file -> IntelliJ fs/write_text_file
        |     +-- run_command-> IntelliJ terminal/*
        |
        +-- Ollama /api/chat
              |
              +-- local model + tool calls
```

The agent prefers IntelliJ for file reads, writes, and terminal commands. It can use local fallbacks when the client lacks those operations. Successful file writes and edits send ACP diffs and file locations to the IDE. The end-of-turn summary lists net changes, so reverting a direct edit removes it from the summary.

Command changes are inferred from file sizes and modification times immediately before and after execution. They include file locations only. Concurrent edits during a command may appear in the summary, and ignored directories such as `node_modules` and `build` are excluded from these scans.

### Source layout

| Module in `src/` | Responsibility |
| --- | --- |
| `index.ts` | ACP handlers, settings, startup, and tool registration |
| `turn.ts` | Model steps, retries, tool updates, and turn cleanup |
| `ollama.ts` and `context.ts` | Ollama transport and conversation compression |
| `session.ts` and `requests.ts` | Session state, request timeouts, and permission decisions |
| `tool-definitions.ts` and `tool-context.ts` | Model-facing schemas and the shared tool interface |
| `file-tools.ts`, `command.ts`, and `workspace.ts` | File operations, command execution, search, and change tracking |

To add a tool, define its schema in `tool-definitions.ts`, implement a handler that accepts `ToolContext`, and register its ACP kind and handler in `index.ts`. TypeScript checks that every schema has a handler. Use `authorize` from `requests.ts` for actions requiring approval and check plan mode before making changes.

## Extending this toward a full coding agent

The current project is a strong ACP baseline, not a reimplementation of every JetBrains-native feature. The next high-value additions are:

1. ACP config options for approval policy and auto-run
2. structured plans (`plan` session updates)
3. richer file diffs in `tool_call_update`
4. parallel tool calls
5. IntelliJ diagnostics/test/build result ingestion
6. optional MCP server forwarding from `session/new`
7. image/vision prompt support for vision-capable Ollama models
8. background tasks/subagents where supported by the ACP client

These are additions to the agent; they do not require turning it into an IntelliJ plugin. ACP is specifically intended to let an IDE connect to a coding agent without a bespoke IDE-agent integration.
