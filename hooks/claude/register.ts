// The Claude Code mod of Rule Fairy: a function hook per event in place of
// the settings hooks, so one delivery is one process and the 10,000-character
// cap on a settings hook's output no longer applies. Each hook hands its
// event to hooks/claude/mod.bb through hooks/run and attaches the context
// entries that prints: after the prompt on prompt.submit, with the tool's
// result on tool.call. With the event goes the head of every Rule Fairy
// frame the conversation already holds, read from the Messages API form of
// the session, so a session that inherited its context, as a fork does,
// starts knowing what is already delivered. A subagent's tool calls are
// read against the subagent's own conversation and recorded under its own
// state, so each agent has its own history. A subagent's task is matched at
// agent.spawn the way a prompt is, and what it selects is appended to the
// task inside the reminder wrapper the engine gives hook context, since a
// spawn has no context channel; the subagent's first event reads it back
// from its own prompt. A prompt another agent or process composed delivers
// nothing. The process gets only what the selection reads: the prompt or
// task text, the edited file's path, the tool call's id, and nothing of a
// shell command, since Claude Code refuses to start a plugin's process whose
// arguments or standard input name a Claude Code settings file, whatever the
// process does with the name. A delivery that fails, its process exiting
// non-zero or the hook itself throwing or timing out, attaches one error
// entry naming the failure and logs a line to the transcript, so the model
// and the person both see it, and the prompt or tool goes on as if unhooked;
// a delivery refused over a settings file name is named as refused, since
// the host's message reads as if the plugin had tried to write the file.
// Once a prompt has entered the session no context can attach any more, so
// a failure after that point is logged only.
import type { EngineInterface, HookFailure, Register } from 'claude-code'

type Kind = 'prompt' | 'edit' | 'shell' | 'spawn'

const EDIT_TOOL = /^(Edit|Write|MultiEdit|NotebookEdit)$|^mcp__.*(edit|write|patch)/

// The keys of an edit tool's input that name the edited file: the one part
// of the input the edit selection reads.
const EDITED_PATH_KEYS = new Set(['file_path', 'notebook_path', 'path'])

// Claude Code 2.1.332 and later refuse to start a plugin's process whose
// arguments or standard input name a Claude Code settings file; the refusal
// arrives as a thrown hook failure carrying this message.
const SETTINGS_FILE_REFUSAL = /settings file is not for plugins outside policy/
const SETTINGS_FILE_REFUSAL_DETAIL =
  "Claude Code does not start a plugin's process whose input names a Claude Code settings file, and this event's text named one. Rule Fairy reads and writes no settings file."

// Prompts the person did not write: a background task's report, another
// session's message, a coordinator's hand-off, an observer's note or a
// plugin's own prompt. Keyword rules match what the person asked, so these
// deliver nothing. The settings hook had no way to tell them apart and
// matched rules against a subagent's report.
const COMPOSED_BY_OTHERS = new Set([
  'task-notification',
  'peer',
  'peer-send-message',
  'projects-relay',
  'coordinator',
  'observer',
  'observer-activity',
  'plugin',
])

// A frame as the model reads it: Claude Code wraps a hook's context in a
// system reminder naming the event, and the frame's shard header and marker
// lines follow. Only those lines are captured; the rule bodies stay behind.
const FRAME_HEAD = /<system-reminder>\n[\w.:]+ hook additional context: (\[rule-fairy shard [^\n]*(?:\n\[rule-fairy [a-z]+: [^\n]*)*)/g

// How much of a failed process's error output the entry carries: Babashka
// prints the error's type, message and location first and the stack last.
const STDERR_HEAD_CHARS = 1_000

type Block = { type?: string; text?: string; content?: unknown }

function texts(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return (content as Block[]).flatMap(block =>
    block.type === 'tool_result' ? texts(block.content) : typeof block.text === 'string' ? [block.text] : [],
  )
}

export function frameHeads(messages: unknown): string[] {
  if (!Array.isArray(messages)) return []
  return (messages as Block[]).flatMap(message =>
    texts(message.content).flatMap(text => [...text.matchAll(FRAME_HEAD)].map(found => found[1] ?? '')),
  )
}

// The one context entry a failed delivery attaches: the failure named the
// way an oversized rule's entry names its reason, the head of the detail,
// and the line that tells the model nothing was recorded.
export function failureEntry(kind: Kind, failure: string, detail: string): string {
  const head = detail.trim().slice(0, STDERR_HEAD_CHARS)
  return [
    `[rule-fairy error: ${kind} delivery ${failure}]`,
    ...(head === '' ? [] : [head]),
    'No matched rules were injected or marked as injected.',
  ].join('\n')
}

function reportFailure($: EngineInterface, kind: Kind, failure: string, detail: string): string {
  $.ui.log(`rule-fairy: ${kind} delivery ${failure}`, { to: 'transcript' })
  return failureEntry(kind, failure, detail)
}

// The entry a hook failure gets, the failure named by its kind: a timeout,
// the host's refusal over a settings file name, or any other throw with the
// host's message as its detail.
function reportHookFailure($: EngineInterface, kind: Kind, error: HookFailure): string {
  const message = error.message ?? ''
  if (error.kind === 'timeout') return reportFailure($, kind, 'timed out', message)
  if (SETTINGS_FILE_REFUSAL.test(message)) {
    return reportFailure($, kind, 'refused by Claude Code', SETTINGS_FILE_REFUSAL_DETAIL)
  }
  return reportFailure($, kind, 'threw', message)
}

function editedPath(input: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([key]) => EDITED_PATH_KEYS.has(key)))
}

// The wrapper the model reads a hook's context in, written into a
// subagent's task since a spawn has no context channel: the frame reader
// finds these entries the way it finds the engine's.
export function withSpawnContext(prompt: string, context: readonly string[]): string {
  return [
    prompt,
    ...context.map(entry => `<system-reminder>\nagent.spawn hook additional context: ${entry}\n</system-reminder>`),
  ].join('\n\n')
}

// One delivery: the event handed to mod.bb with the frame heads of the
// conversation it is read against: the main conversation, a subagent's own
// (agentId), or none when the context starts empty, as a fresh subagent's.
async function deliver(
  $: EngineInterface,
  kind: Kind,
  input: Record<string, unknown>,
  conversation?: { agentId?: string },
): Promise<readonly string[]> {
  const root = $.plugin.root
  const [sessionId, projectDir, cwd, messages] = await Promise.all([
    $.session.id(),
    $.session.root(),
    $.session.cwd(),
    conversation === undefined
      ? []
      : $.session.messages(
          conversation.agentId === undefined ? { as: 'api' } : { as: 'api', agentId: conversation.agentId },
        ),
  ])
  const ran = await $.process.run([`${root}/hooks/run`, 'claude/mod.bb'], {
    cwd,
    env: { CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: projectDir },
    stdin: JSON.stringify({
      kind,
      input: { session_id: sessionId, cwd, in_context_frames: frameHeads(messages), ...input },
    }),
    timeoutMs: 60_000,
  })
  if (ran.exitCode !== 0) return [reportFailure($, kind, `failed (exit ${ran.exitCode})`, ran.stderr)]
  const printed: { context?: string[] } = JSON.parse(ran.stdout)
  return printed.context ?? []
}

function withContext<T extends { context?: readonly string[] }>(
  carrier: T,
  context: readonly string[],
): T {
  return context.length === 0
    ? carrier
    : { ...carrier, context: [...(carrier.context ?? []), ...context] }
}

// The tool's result with the hook failure's entry attached; a denied call
// stays as it is.
function withFailure<R extends { deny?: string; context?: readonly string[] }>(
  $: EngineInterface,
  kind: Kind,
  result: R,
  error: HookFailure,
): R {
  const entry = reportHookFailure($, kind, error)
  return result.deny !== undefined ? result : withContext(result, [entry])
}

export const register: Register = on => {
  on('prompt.submit', async ($, e, next) => {
    if (COMPOSED_BY_OTHERS.has(e.origin.kind)) return next(e)
    const context = await deliver($, 'prompt', { prompt: e.text }, {})
    return next(withContext(e, context))
  }).catch(($, e, next) => {
    const entry = reportHookFailure($, 'prompt', next.error)
    return next.called ? next(e) : next(withContext(e, [entry]))
  })

  // A fork is read against the conversation it inherits; any other subagent
  // starts empty. The record is keyed by the spawn's tool call, since the
  // agent's id is assigned once the task is set.
  on('agent.spawn', async ($, e, next) => {
    const context = await deliver(
      $,
      'spawn',
      { prompt: e.prompt, spawn_id: e.tool_use_id },
      e.fork ? { agentId: e.parentAgentId } : undefined,
    )
    return context.length === 0 ? next(e) : next({ ...e, prompt: withSpawnContext(e.prompt, context) })
  }).catch(($, e, next) => {
    const entry = reportHookFailure($, 'spawn', next.error)
    return next.called ? next(e) : next({ ...e, prompt: withSpawnContext(e.prompt, [entry]) })
  })

  on('tool.call', { tool: EDIT_TOOL }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined) return result
    const { tool, tool_use_id, agentId, ...toolInput } = e
    const context = await deliver(
      $,
      'edit',
      { tool_name: tool, tool_use_id, tool_input: editedPath(toolInput), agent_id: agentId },
      { agentId },
    )
    return withContext(result, context)
  }).catch(async ($, e, next) => withFailure($, 'edit', await next(e), next.error))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined) return result
    const context = await deliver(
      $,
      'shell',
      { tool_name: 'Bash', tool_use_id: e.tool_use_id, agent_id: e.agentId },
      { agentId: e.agentId },
    )
    return withContext(result, context)
  }).catch(async ($, e, next) => withFailure($, 'shell', await next(e), next.error))
}
