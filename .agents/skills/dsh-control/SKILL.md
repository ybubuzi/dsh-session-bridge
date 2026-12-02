---
name: dsh-control
description: Control live and offline DeepSeek Harness (DSH) sessions from Antigravity — list workspaces, search sessions, create or natively fork DSH sessions, inspect/switch LLM models, send or steer prompts (with auto-resume), read messages/errors/tool-call details, inspect live chain-of-thought, cancel turns, and archive sessions.
---

# Controlling DSH Sessions from Antigravity

This repository exposes **11 streamlined MCP tools** via `scripts/agy-mcp-server.mjs` talking to `src/rpc.ts` (`~/.dsh/session-bridge-rpc.json`):

| Tool | Purpose |
| :--- | :--- |
| `dsh_workspaces` | List all registered DSH workspaces, session counts, and RPC host PID |
| `dsh_find` | Search live and offline sessions across all workspaces |
| `dsh_create` | Create a top-level session (auto-registers `cwd` as a workspace if new) |
| `dsh_fork` | Natively fork a session at tail or `atSeq` (escape turn limits / branch work, optional model override) |
| `dsh_send` | Send `queue` or `steer` message (auto-resumes offline sessions by default) |
| `dsh_read` | Read messages, errors, tool call/result details (`includeTools: true`), or `granularity: "segments"` |
| `dsh_wait` | Wait for next reply or step segment (short-circuits immediately on turn error) |
| `dsh_status` | Read live or offline session progress, `lastError`, `modelSelection`, and live CoT |
| `dsh_model` | List available `provider/model` routes, read session model, or hot-switch model |
| `dsh_cancel` | Abort active turn of a running session |
| `dsh_archive` | Archive, unarchive, or list archived sessions (`action: "archive" \| "unarchive" \| "list"`) |

## CLI Usage

```powershell
node scripts/agy-mcp-server.mjs --cli dsh_model "{\"action\":\"list\"}"
node scripts/agy-mcp-server.mjs --cli dsh_fork "{\"sessionId\":\"<id>\",\"prompt\":\"继续\"}"
node scripts/agy-mcp-server.mjs --cli dsh_read "{\"sessionId\":\"<id>\",\"includeTools\":true,\"limit\":10}"
```
