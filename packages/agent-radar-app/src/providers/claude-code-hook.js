// Bundled Claude command hook. It never prints policy/output or sends chat, tool inputs,
// answers, transcript contents or credentials. A missing App is a quiet no-op.
import { connect } from 'node:net'
import { lstatSync } from 'node:fs'

export const socketName = 'claude-code.v1.sock'
export const events = Object.freeze(['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Elicitation',
  'ElicitationResult', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure'])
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
  if (raw.agent_id || raw.agent_type || raw.parent_session_id || raw.parent_tool_use_id) return null
  return { event: expected, session: raw.session_id, transcript,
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
    const signal = hookEnvelope(JSON.parse(Buffer.concat(chunks, length).toString('utf8')), event, process.env.CLAUDE_CODE_ENTRYPOINT)
    if (!signal) return
    await new Promise((resolve) => {
      socket = connect(socketName)
      socket.on('error', resolve)
      socket.once('connect', () => socket.end(JSON.stringify(signal)))
      socket.once('close', resolve)
      socket.setTimeout(150, () => socket.destroy())
    })
  } catch {} finally { socket?.destroy() }
}

if (process.argv[3]?.startsWith('agent-radar:claude-code:')) await relay([process.argv[2], process.argv[4]])
