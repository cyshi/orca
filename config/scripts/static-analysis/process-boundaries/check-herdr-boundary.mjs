import path from 'node:path'
import { isTestOnlySourcePath } from './test-only-source-path.mjs'

// Check both ends: the hosts must select the managed route, and only its gateway can
// own a live client. This is an import regression check, not a sandbox for user shells.
const requiredRoutes = new Map([
  [
    'runtime/agent-session/installation/structured-agent-session-host-assembly.ts',
    'nativeRegistration('
  ],
  ['runtime/agent-session/herdr/adapter.ts', 'HerdrSession'],
  ['automations/runtime-automation-service.ts', 'launch: chatDispatcher'],
  ['agent-launch/agent-launch-executor.ts', 'usesHerdr('],
  [
    'runtime/rpc/methods/orchestration/worker/start/launch/worker-agent-host-preflight.ts',
    'usesHerdr('
  ],
  ['avatar-generation/avatar-image-agent-run.ts', 'HerdrSession.open('],
  ['text-generation/agent-generation-request.ts', 'generateWithHerdr(']
])
const inside = 'src/main/herdr/'
const prefix = 'src/main/'
const routed = (file) => requiredRoutes.get(file.slice(prefix.length))
export function mayImportHerdr(file, text) {
  return (
    file.startsWith(prefix) &&
    !isTestOnlySourcePath(file) &&
    (routed(file) ||
      file.startsWith(inside) ||
      file.startsWith(`${prefix}runtime/agent-session/herdr/`) ||
      /@anthropic-ai\/|@openai\/|@google\/genai|['"]openai['"]/.test(text) ||
      /herdr|ORCA_HERDR_CORE|NativeTerminal\.launch/i.test(text))
  )
}

export function checkHerdrBoundary(sources, specifiersFor) {
  const violations = []
  for (const [file, text] of sources) {
    if (!mayImportHerdr(file, text)) {
      continue
    }
    const route = routed(file)
    if (
      route &&
      (!text.includes(route) ||
        /\b(createAdapter|createTerminalSurface|deliverTerminalLaunchPrompt|spawnProcess|launchAutomationTerminalAgent)\s*\(/.test(
          text
        ))
    ) {
      violations.push(`${file}: expected only managed route ${route}`)
    }
    if (
      /ORCA_HERDR_CORE/.test(text) ||
      (text.includes('NativeTerminal.launch') && file !== `${inside}gateway.ts`)
    ) {
      violations.push(`${file}: forbidden Herdr override or direct launch`)
    }
    for (const id of specifiersFor(file, text, { runtimeOnly: true })) {
      const source = id.startsWith('.') ? path.posix.join(path.posix.dirname(file), id) : id
      if (
        /(?:^|\/)herdr\/(?:core|terminal)(?:\.[cm]?[jt]s)?$/.test(source) &&
        file !== `${inside}gateway.ts` &&
        file !== `${inside}terminal.ts`
      ) {
        violations.push(`${file}: direct Herdr client import ${id}`)
      }
      if (
        (/^(?:@anthropic-ai\/|@openai\/|openai$|@google\/genai)/.test(id) &&
          !(
            id === '@anthropic-ai/claude-agent-sdk' &&
            (file === `${prefix}claude/claude-agent-sdk-loader.ts` ||
              file === `${prefix}claude/transcripts/claude-conversation-fork-worker-entry.ts`)
          )) ||
        ((route || file.startsWith(`${prefix}runtime/agent-session/herdr/`)) &&
          /^(?:@agentclientprotocol\/|(?:node:)?child_process$)/.test(id))
      ) {
        violations.push(`${file}: direct provider or process import ${id}`)
      }
    }
  }
  if (violations.length) {
    console.error(violations.join('\n'))
  }
  return violations.length ? 1 : 0
}
