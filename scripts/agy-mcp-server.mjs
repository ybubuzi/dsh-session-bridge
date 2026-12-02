#!/usr/bin/env node
/**
 * Antigravity <-> DSH Session Bridge MCP Server & CLI Client (v2 Streamlined).
 *
 * Exposes 11 orthogonal, high-leverage tools tailored for external orchestration:
 *   1. dsh_workspaces  — List registered workspaces & RPC host health
 *   2. dsh_find        — Search live & offline sessions across all workspaces
 *   3. dsh_create      — Create top-level session (auto-registers workspace if new)
 *   4. dsh_fork        — Native session fork at tail or atSeq (escapes turn limits / branches work)
 *   5. dsh_send        — Send message or steer mid-turn (auto-resumes offline sessions by default)
 *   6. dsh_read        — Read messages, errors, tool call/result details, or step segments
 *   7. dsh_wait        — Wait for next reply or step segment (short-circuits immediately on error)
 *   8. dsh_status      — Inspect live or offline session progress, lastError, model, and live CoT
 *   9. dsh_model       — List available providers/models, inspect or hot-switch session model
 *  10. dsh_cancel      — Abort active turn of a running session
 *  11. dsh_archive     — Archive, unarchive, or list archived sessions (3-in-1)
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SERVER_INFO = {
  name: 'dsh-session-bridge-mcp',
  version: '0.9.0',
}

function resolveDshHome() {
  const envHome = process.env.DSH_HOME?.trim()
  return envHome && envHome !== '' ? envHome : join(homedir(), '.dsh')
}

export function rpcDiscoveryPath(dshHome = resolveDshHome()) {
  return join(dshHome, 'session-bridge-rpc.json')
}

export const MCP_TOOLS = [
  {
    name: 'dsh_workspaces',
    rpcTool: 'workspaces',
    description: 'List all workspaces registered in the running DSH instance (workspaceId, path, sessionCount, totalArchived), plus RPC host PID.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_find',
    rpcTool: 'session_bridge_find',
    description: 'Search DSH sessions across ALL workspaces by query, title, sessionId, workspaceId, or cwd. Returns both live (running/idle) and offline sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring matched against sessionId, title, and cwd.' },
        sessionId: { type: 'string', description: 'Filter by sessionId substring.' },
        title: { type: 'string', description: 'Filter by session title substring.' },
        workspaceId: { type: 'string', description: 'Filter by exact workspaceId.' },
        cwd: { type: 'string', description: 'Filter by working directory substring.' },
        liveOnly: { type: 'boolean', description: 'When true, only return live in-memory sessions (default false).' },
        limit: { type: 'number', description: 'Max items to return (default 10, max 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_create',
    rpcTool: 'session_bridge_create',
    description: 'Create a NEW top-level DSH session in workspaceId or cwd (automatically creates a DSH workspace group if cwd is an unregistered directory), optionally send its first prompt, and optionally wait for the reply.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target DSH workspaceId (takes precedence over cwd).' },
        cwd: { type: 'string', description: 'Target working directory path (pass workspaceId or cwd).' },
        title: { type: 'string', description: 'Optional bridge-side alias label for find-by-name.' },
        prompt: { type: 'string', description: 'Optional initial user prompt sent immediately after creation.' },
        agentPreset: { type: 'string', description: 'Optional DSH agent preset id (defaults to host default preset).' },
        provider: { type: 'string', description: 'Optional LLM provider override.' },
        model: { type: 'string', description: 'Optional LLM model override.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort override (off/low/medium/high/xhigh/max).' },
        ensureWorkspace: { type: 'boolean', description: 'Auto-register cwd as a DSH workspace if not yet registered (default true).' },
        waitForReply: { type: 'boolean', description: 'When true and prompt is given, block until the first reply or turn error arrives.' },
        timeoutMs: { type: 'number', description: 'Wait timeout in ms (default 180000, max 3600000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_fork',
    rpcTool: 'dsh_fork',
    description: 'Natively FORK an existing DSH session (live or offline) from its tail or an exact event seq (`atSeq`) into a fresh top-level session — ideal for continuing past upstream turn limits, rewinding before a mistake, or running A/B branches. Optionally switch model and send a continuation prompt.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Source sessionId to fork from (live or offline).' },
        atSeq: { type: 'number', description: 'Inclusive event seq to fork through (omit to fork from the latest event).' },
        workspaceId: { type: 'string', description: 'Optional target workspaceId override (defaults to source session workspace).' },
        cwd: { type: 'string', description: 'Optional working directory override (defaults to source session cwd).' },
        title: { type: 'string', description: 'Optional bridge-side alias label for the new forked session.' },
        provider: { type: 'string', description: 'Optional new LLM provider override (overrides historical route).' },
        model: { type: 'string', description: 'Optional new LLM model override (overrides historical route).' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort override.' },
        prompt: { type: 'string', description: 'Optional continuation prompt sent immediately to the forked session.' },
        waitForReply: { type: 'boolean', description: 'When true and prompt is given, wait for the forked session reply.' },
        timeoutMs: { type: 'number', description: 'Wait timeout in ms (default 180000, max 3600000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_send',
    rpcTool: 'session_bridge_send',
    description: 'Send a message to any DSH session. Automatically resumes offline sessions first by default (`autoResume: true`). mode="queue" appends a turn; mode="steer" injects mid-turn steering into a running session.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'message'],
      properties: {
        sessionId: { type: 'string', description: 'Target DSH sessionId (live or offline).' },
        message: { type: 'string', description: 'User message text to send.' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) appends a turn; steer interrupts/guides a running turn.' },
        autoResume: { type: 'boolean', description: 'Automatically bring an offline session online before sending (default true).' },
        waitForReply: { type: 'boolean', description: 'When true, wait for the next reply (short-circuits immediately on turn error).' },
        timeoutMs: { type: 'number', description: 'Wait timeout in ms (default 180000, max 3600000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_read',
    rpcTool: 'dsh_read',
    description: 'Read messages, errors, optional tool call arguments & results (`includeTools: true`), or step-by-step segments (`granularity: "segments"`) from any live or offline DSH session.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'DSH sessionId (live or offline).' },
        granularity: { type: 'string', enum: ['messages', 'segments'], description: 'messages (default, latest N rows) or segments (forward step-by-step cursor paging).' },
        sinceSeq: { type: 'number', description: 'Only return items with seq > sinceSeq.' },
        limit: { type: 'number', description: 'Max items to return (default 20 for messages, 10 for segments).' },
        role: { type: 'string', enum: ['user', 'assistant', 'error', 'tool', 'both'], description: 'Filter message rows by role (default both; role="tool" automatically enables includeTools).' },
        includeReasoning: { type: 'boolean', description: 'Include assistant chain-of-thought blocks (default true).' },
        includeTools: { type: 'boolean', description: 'Expand tool/call arguments and tool/result outputs inline (default false).' },
        maxToolChars: { type: 'number', description: 'Max characters per tool argument/result snippet (default 1500).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_wait',
    rpcTool: 'session_bridge_wait',
    description: 'Wait for new assistant output on a live DSH session after sinceSeq. Short-circuits immediately with `error` if the turn fails.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Live DSH sessionId to wait on.' },
        sinceSeq: { type: 'number', description: 'Event seq anchor returned by dsh_send / dsh_create / dsh_fork (-1 = from start).' },
        timeoutMs: { type: 'number', description: 'Wait budget in ms (default 180000, max 3600000).' },
        requireTurnEnd: { type: 'boolean', description: 'Wait for turn/end event as well (default false).' },
        waitFor: { type: 'string', enum: ['reply', 'segment'], description: 'reply (default) or segment (step-by-step output).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_status',
    rpcTool: 'session_bridge_status',
    description: 'Inspect a DSH session (works on BOTH live and offline sessions without waking offline ones): running/idle/offline, openTurn, lastTurnOutcome, lastError, modelSelection, stall detection, and live CoT.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'DSH sessionId (live or offline).' },
        stalledMsThreshold: { type: 'number', description: 'Stall threshold in ms for running sessions (default 60000).' },
        recent: { type: 'number', description: 'Number of recent rows to include (default 8, max 20).' },
        reasoning: { type: 'string', enum: ['none', 'last', 'live', 'tail'], description: 'Chain-of-thought slice mode (default tail).' },
        autoResume: { type: 'boolean', description: 'Bring offline session online before reading status (default false = read-only offline snapshot).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_model',
    rpcTool: 'dsh_model',
    description: 'List all available LLM providers & models in DSH (`action: "list"`), inspect a session current model (`action: "current"`), or hot-switch a session model & reasoningEffort (`action: "switch"`, validates model before applying).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'current', 'switch'], description: 'Operation (auto-inferred if omitted: no sessionId -> list; sessionId only -> current; sessionId+provider+model -> switch).' },
        sessionId: { type: 'string', description: 'Target sessionId (for current or switch).' },
        provider: { type: 'string', description: 'Provider id (filter in list, or target provider in switch).' },
        model: { type: 'string', description: 'Model id (target model in switch).' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort (off/low/medium/high/xhigh/max) when switching.' },
        query: { type: 'string', description: 'Optional case-insensitive substring filter when listing models.' },
        autoResume: { type: 'boolean', description: 'Bring an offline session online when switching its model (default true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cancel',
    rpcTool: 'session_bridge_cancel',
    description: 'Abort the active turn of a running DSH session (optionally preserving queued inbox messages via keepInbox=true).',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', description: 'Live DSH sessionId to cancel.' },
        keepInbox: { type: 'boolean', description: 'Keep queued messages instead of clearing inbox (default false).' },
        cause: { type: 'string', description: 'Optional cancellation reason.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_archive',
    rpcTool: 'dsh_archive',
    description: 'Archive (`action: "archive"`), unarchive (`action: "unarchive"`), or list archived DSH sessions (`action: "list"`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['archive', 'unarchive', 'list'], description: 'Action (defaults to "archive" when sessionId is given, or "list" when omitted).' },
        sessionId: { type: 'string', description: 'SessionId to archive or unarchive.' },
        stopActivity: { type: 'boolean', description: 'When archiving a running session, stop its active work too (default false).' },
        resolveTitles: { type: 'boolean', description: 'When listing, resolve titles from logs (default false).' },
        limit: { type: 'number', description: 'When listing, max newest archived ids to return (default 50, max 500).' },
      },
      additionalProperties: false,
    },
  },
]

const TOOL_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]))
for (const t of MCP_TOOLS) {
  TOOL_BY_NAME.set(t.rpcTool, t)
}

export async function readDiscoveryInfo(dshHome = resolveDshHome()) {
  const filePath = rpcDiscoveryPath(dshHome)
  let raw
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    throw new Error(
      `未找到 DSH 会话桥 RPC 端点文件 (${filePath})。请确认 DSH NEXT 正在运行并已加载新版 dsh-session-bridge。`,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`DSH RPC 端点文件损坏 (${filePath})，请重启 DSH 重新生成。`)
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.url !== 'string' ||
    typeof parsed.token !== 'string' ||
    parsed.token === ''
  ) {
    throw new Error(`DSH RPC 端点文件缺少 url 或 token 字段 (${filePath})。`)
  }
  return { ...parsed, filePath }
}

export async function invokeDshRpc(toolName, args = {}, options = {}) {
  const entry = TOOL_BY_NAME.get(toolName)
  const rpcTool = entry ? entry.rpcTool : toolName
  const discovery = options.discovery ?? (await readDiscoveryInfo(options.dshHome))

  let response
  try {
    response = await fetch(discovery.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${discovery.token}`,
      },
      body: JSON.stringify({ tool: rpcTool, args: args ?? {} }),
      signal: options.signal,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `无法连接 DSH 本地 RPC 桥 (${discovery.url}, pid=${String(discovery.pid ?? '?')}): ${detail}。DSH 可能已退出，请启动或重启 DSH。`,
    )
  }

  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(`DSH RPC 返回了非 JSON 响应 (HTTP ${response.status})`)
  }

  if (!response.ok || payload?.ok !== true) {
    const msg = typeof payload?.message === 'string' ? payload.message : `HTTP ${response.status}`
    throw new Error(`DSH RPC 调用失败 [${rpcTool}]: ${msg}`)
  }

  return payload
}

function formatMcpToolResult(payload) {
  const parts = []
  if (typeof payload.text === 'string' && payload.text.trim() !== '') {
    parts.push(payload.text.trim())
  }
  if (payload.result !== undefined) {
    parts.push('```json\n' + JSON.stringify(payload.result, null, 2) + '\n```')
  }
  return {
    content: [{ type: 'text', text: parts.join('\n\n') || 'OK' }],
    ...(payload.result !== undefined && typeof payload.result === 'object' && payload.result !== null
      ? { structuredContent: payload.result }
      : {}),
  }
}

export async function handleMcpMessage(msg, options = {}) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg
  const isNotification = id === undefined

  try {
    if (method === 'initialize') {
      if (isNotification) return null
      const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05'
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      }
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null
    }

    if (method === 'ping') {
      if (isNotification) return null
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        },
      }
    }

    if (method === 'tools/call') {
      if (isNotification) return null
      const toolName = typeof params?.name === 'string' ? params.name : ''
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      if (!TOOL_BY_NAME.has(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        }
      }
      try {
        const payload = await invokeDshRpc(toolName, toolArgs, options)
        return {
          jsonrpc: '2.0',
          id,
          result: formatMcpToolResult(payload),
        }
      } catch (toolError) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: toolError instanceof Error ? toolError.message : String(toolError) }],
          },
        }
      }
    }

    if (isNotification) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    }
  } catch (error) {
    if (isNotification) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    }
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0)
  let useContentLength = null

  function sendResponse(obj) {
    if (!obj) return
    const body = JSON.stringify(obj)
    if (useContentLength === true) {
      const byteLen = Buffer.byteLength(body, 'utf8')
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${body}`)
    } else {
      process.stdout.write(body + '\n')
    }
  }

  function dispatchRaw(jsonText) {
    const trimmed = jsonText.trim()
    if (!trimmed) return
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    if (Array.isArray(parsed)) {
      Promise.all(parsed.map((item) => handleMcpMessage(item))).then((results) => {
        const replies = results.filter(Boolean)
        if (replies.length > 0) sendResponse(replies)
      })
    } else {
      void handleMcpMessage(parsed).then((reply) => {
        if (reply) sendResponse(reply)
      })
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      if (useContentLength === null) {
        const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('utf8').trimStart()
        if (!preview) return
        useContentLength = /^content-length:/i.test(preview)
      }

      if (useContentLength) {
        const headerEndCrLf = buffer.indexOf('\r\n\r\n')
        const headerEndLf = buffer.indexOf('\n\n')
        let sepIndex = -1
        let sepLen = 0
        if (headerEndCrLf !== -1 && (headerEndLf === -1 || headerEndCrLf < headerEndLf)) {
          sepIndex = headerEndCrLf
          sepLen = 4
        } else if (headerEndLf !== -1) {
          sepIndex = headerEndLf
          sepLen = 2
        }
        if (sepIndex === -1) return
        const headerStr = buffer.subarray(0, sepIndex).toString('utf8')
        const match = /content-length:\s*(\d+)/i.exec(headerStr)
        if (!match) {
          buffer = buffer.subarray(sepIndex + sepLen)
          continue
        }
        const contentLen = Number(match[1])
        const totalLen = sepIndex + sepLen + contentLen
        if (buffer.length < totalLen) return
        const payload = buffer.subarray(sepIndex + sepLen, totalLen).toString('utf8')
        buffer = buffer.subarray(totalLen)
        dispatchRaw(payload)
      } else {
        const nl = buffer.indexOf('\n')
        if (nl === -1) return
        const line = buffer.subarray(0, nl).toString('utf8')
        buffer = buffer.subarray(nl + 1)
        dispatchRaw(line)
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    drainBuffer()
  })
}

async function runCli(argv) {
  const tool = argv[0]
  if (!tool || tool === '--help' || tool === '-h') {
    console.log('Usage: node scripts/agy-mcp-server.mjs --cli <tool> [jsonArgs]')
    console.log('Tools (' + String(MCP_TOOLS.length) + '): ' + MCP_TOOLS.map((t) => t.name).join(', '))
    return
  }
  const rawArgs = argv[1]
  const parsedArgs = rawArgs ? JSON.parse(rawArgs) : {}
  const res = await invokeDshRpc(tool, parsedArgs)
  if (typeof res.text === 'string' && res.text.trim() !== '') {
    console.log(res.text)
    console.log('---')
  }
  console.log(JSON.stringify(res.result, null, 2))
}

const isDirectRun = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))
const isDirectWin =
  process.argv[1] &&
  new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1').toLowerCase() ===
    process.argv[1].replace(/\\/g, '/').toLowerCase()

if (isDirectRun || isDirectWin) {
  const cliAt = process.argv.indexOf('--cli')
  if (cliAt !== -1) {
    runCli(process.argv.slice(cliAt + 1)).catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
  } else {
    startStdioServer()
  }
}
