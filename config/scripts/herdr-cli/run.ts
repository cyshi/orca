import { appendFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { NativeChat } from './native'
import { delegate } from './workflow'

const { values } = parseArgs({
  options: {
    cwd: { type: 'string' },
    chat: { type: 'string', multiple: true },
    task: { type: 'string' },
    expect: { type: 'string' }
  }
})
if (
  !values.cwd ||
  (!values.task && !values.chat?.length) ||
  Boolean(values.task) !== Boolean(values.expect)
) {
  throw new Error(
    'Supply --cwd DIR and --chat TEXT (repeatable) and/or --task TEXT --expect RESULT'
  )
}
if (
  !process.env.HC_SESSION?.startsWith('orca-') ||
  process.env.HC_SOCKET ||
  process.env.HC_TERMINAL_ID
) {
  throw new Error(
    'Run outside Herdr with a dedicated HC_SESSION=orca-... and no HC_SOCKET override'
  )
}
const cwd = realpathSync(values.cwd)
const base = join(homedir(), '.cache', 'orca-hc-poc')
mkdirSync(base, { recursive: true, mode: 0o700 })
const profile = mkdtempSync(join(base, 'run-'))
function record(event: string, data: Record<string, unknown>) {
  const row = JSON.stringify({ at: Date.now(), event, ...data })
  appendFileSync(join(profile, 'trace.jsonl'), `${row}\n`, { mode: 0o600 })
  console.log(row)
}
record('start', { session: process.env.HC_SESSION, profile })
const chat = new NativeChat(cwd, record)
try {
  const lead = chat.open()
  for (const text of values.chat ?? []) {
    chat.ask(lead, `Chat with the user. Message: ${JSON.stringify(text)}`)
  }
  if (values.task && values.expect && !delegate(profile, chat, lead, values.task, values.expect)) {
    process.exitCode = 2
  }
} finally {
  chat.dispose()
}
