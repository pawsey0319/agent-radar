// Bundled Claude command hook. It never prints policy/output or sends chat, tool inputs,
// answers, transcript contents or credentials. A missing App is a quiet no-op.
import { connect } from 'node:net'
import { lstatSync } from 'node:fs'

export const socketName = 'claude-code.v1.sock'
// A whitespace prefix remains a valid JSON envelope for older listeners. Only
// title-bearing hooks ask for a one-shot title grant; silence means status only.
export const titleProbe = '\t'
export const events = Object.freeze(['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Elicitation',
  'ElicitationResult', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'SessionEnd'])
const id = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu
export const validId = (value) => typeof value === 'string' && id.test(value)
const atom = /^[\w.-]{1,120}$/u
const short = (value) => typeof value === 'string' && atom.test(value) ? value : undefined
const path = (value) => typeof value === 'string' && value.startsWith('/') && value.length <= 4096 &&
  !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined

export function hookEnvelope(raw, expected, entrypoint) {
  if (!events.includes(expected) || !['cli', 'sdk-cli'].includes(entrypoint) || raw?.hook_event_name !== expected || !validId(raw.session_id)) return null
  const transcript = path(raw.transcript_path)
  if (!transcript) return null
  // Subagent/agent-mode events with explicit parent hints cannot pass as CLI roots.
  if (raw.agent_id || raw.agent_type || raw.parent_session_id || raw.parent_tool_use_id || raw.is_subagent || raw.is_sidechain || raw.isSidechain) return null
  return { event: expected, client: 'cli', session: raw.session_id, transcript,
    prompt: short(raw.prompt_id), toolUse: short(raw.tool_use_id),
    elicitation: short(raw.elicitation_id), tool: short(raw.tool_name), mcp: short(raw.mcp_server_name) }
}

async function relay([dir, event]) {
  let socket
  try {
    const directory = lstatSync(dir)
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) return
    process.chdir(dir)
    const file = lstatSync(socketName)
    if (!file.isSocket() || file.uid !== process.getuid() || (file.mode & 0o077)) return
    let length = 0
    const chunks = []
    // Claude tools can carry secrets and large inputs. Bound transient parsing and
    // drop every non-allowlisted field before anything goes over the private channel.
    const timeout = setTimeout(() => process.exit(0), 300)
    timeout.unref()
    for await (const chunk of process.stdin) {
      length += chunk.length
      if (length > 1024 * 1024) return
      chunks.push(chunk)
    }
    let input = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
    chunks.length = 0
    const signal = hookEnvelope(input, event, process.env.CLAUDE_CODE_ENTRYPOINT)
    if (!signal) return
    const rawTitle = event === 'SessionStart' || event === 'UserPromptSubmit' ? input.session_title : undefined
    const title = typeof rawTitle === 'string' && JSON.stringify(rawTitle).length <= 2048 ? rawTitle : null
    const wantsTitleGrant = event === 'SessionStart' || (event === 'UserPromptSubmit' && title !== null)
    input = undefined
    await new Promise((resolve) => {
      // Keep the relay and its ancestors inspectable until the listener has
      // accepted this local connection. No caller-supplied PID is forwarded.
      socket = connect(socketName)
      socket.on('error', resolve)
      let fallback
      socket.once('connect', () => {
        if (!wantsTitleGrant) return socket.end(JSON.stringify(signal))
        const send = reply => {
          clearTimeout(fallback)
          if (socket.destroyed || socket.writableEnded) return
          if (reply?.toString() === '1') signal.title = title
          socket.end(JSON.stringify(signal))
        }
        socket.once('data', send)
        fallback = setTimeout(send, 60)
        socket.write(titleProbe)
      })
      socket.once('close', () => { clearTimeout(fallback); resolve() })
      socket.setTimeout(150, () => socket.destroy())
    })
  } catch {} finally { socket?.destroy() }
}

if (process.argv[3]?.startsWith('agent-radar:claude-code:')) await relay([process.argv[2], process.argv[4]])
