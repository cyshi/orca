export type NativeAgent = 'codex' | 'claude' | 'antigravity'

export function usesHerdr(agent?: string): agent is NativeAgent {
  return (
    process.env.ORCA_HERDR_CORE !== '0' &&
    (agent === 'codex' || agent === 'claude' || agent === 'antigravity')
  )
}

export const nativeSessionId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

export function nativeCommand(
  agent: NativeAgent,
  resume?: string,
  model?: string,
  readOnly = false
): string[] {
  if (resume !== undefined && (typeof resume !== 'string' || !nativeSessionId.test(resume))) {
    throw new Error('Invalid native resume ID')
  }
  const selection = model && model !== 'default' && model !== 'auto' ? ['--model', model] : []
  if (agent === 'codex') {
    return [
      process.env.ORCA_HERDR_CODEX ?? 'codex',
      '--no-daemon',
      '--no-alt-screen',
      '--sandbox',
      readOnly ? 'read-only' : 'workspace-write',
      '--ask-for-approval',
      'on-request',
      ...selection,
      ...(resume ? ['resume', resume] : [])
    ]
  }
  if (readOnly) {
    throw new Error('Read-only launch needs native sandbox enforcement')
  }
  if (agent === 'claude') {
    return [
      process.env.ORCA_HERDR_CLAUDE ?? 'claude',
      '--permission-mode',
      'default',
      ...selection,
      ...(resume ? ['--resume', resume] : [])
    ]
  }
  return [
    process.env.ORCA_HERDR_AGY ?? 'agy',
    '--no-server',
    ...selection,
    ...(resume ? ['--conversation', resume] : [])
  ]
}
