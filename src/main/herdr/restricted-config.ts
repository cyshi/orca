import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { parse } from 'smol-toml'
import { codexReadOnlyThreadConfig } from '../codex/structured/prompts/codex-read-only-thread-config'
import { antigravityToolFreeSettings } from '../text-generation/policies/source-control-antigravity-policy'
import type { Boot } from './terminal'

async function serverNames(path: string) {
  const toml = await readFile(path, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return ''
    }
    throw error
  })
  const names = Object.keys(parse(toml).mcp_servers ?? {})
  if (names.some((name) => !/^[a-zA-Z0-9_-]+$/.test(name))) {
    throw new Error('Cannot disable a Codex MCP server')
  }
  return names
}

async function restrictedCodex(boot: Boot) {
  const home = boot.env.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex')
  const paths = new Set(['/etc/codex/config.toml', join(home, 'config.toml')])
  let cwd = boot.cwd
  while (true) {
    paths.add(join(cwd, '.codex', 'config.toml'))
    if (cwd === dirname(cwd)) {
      break
    }
    cwd = dirname(cwd)
  }
  const disabled = new Set((await Promise.all(Array.from(paths, serverNames))).flat())
  const flags = {
    ...codexReadOnlyThreadConfig('reply-only'),
    'features.image_generation': boot.purpose === 'avatar',
    'features.multi_agent_v2': false,
    'features.code_mode': false,
    'features.js_repl': false,
    'features.unified_exec_tty': false,
    'features.shell_snapshot': false,
    allow_login_shell: false,
    ...Object.fromEntries([...disabled].map((name) => [`mcp_servers.${name}.enabled`, false]))
  }
  return Object.entries(flags).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`])
}

export function restrictedConfig(boot: Boot) {
  return async () => {
    if (boot.agent === 'claude') {
      throw new Error('No verified restricted Claude CLI configuration')
    }
    const args =
      boot.agent === 'codex'
        ? await restrictedCodex(boot)
        : ['--settings', JSON.stringify(antigravityToolFreeSettings(true, true))]
    return { args, dispose: async () => {} }
  }
}
