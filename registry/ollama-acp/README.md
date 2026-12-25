# <img src="./icon.svg" alt="" width="32" height="32"> Ollama Agent

Ollama Agent connects any IDE or editor that supports the Agent Client Protocol (ACP) to Ollama.

It can inspect, edit, and test your code, run shell commands, and iterate until the task is done. It prefers IDE file and terminal operations and supports local fallbacks when those operations are unavailable.

## Install

```bash
npx ollama-acp
```

Or build from source:

```bash
git clone https://github.com/chirag-ji/ollama-acp.git
cd ollama-acp
npm install
npm run build
```

## Setup

Add an Ollama ACP agent in your editor. Set the command to `npx` and pass `-y` and `ollama-acp@latest` as separate arguments. For a source build, use `node` with the absolute path to `dist/index.js`.

Run the interactive terminal setup to configure the Ollama server URL and an optional API key for remote/authenticated servers:

```bash
npx ollama-acp --setup
```

Credentials are stored in `~/.ollama-acp/state.json`.

## Requirements

- Node.js 20+
- Ollama running at `http://127.0.0.1:11434` (or a remote Ollama server)
- A tool-capable model (e.g. `qwen3-coder`)
- An IDE or editor that can launch an ACP agent over stdio
