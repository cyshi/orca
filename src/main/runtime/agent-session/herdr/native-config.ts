import { randomUUID } from 'node:crypto'
import { mkdir, open, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'smol-toml'
import { claudeServerConfigs } from '../../../bots/tools/bot-tools-claude'
import {
  codexBotToolsThreadConfig,
  readCodexStdioToolNames
} from '../../../bots/tools/bot-tools-codex'
import type { SessionMcpTools } from '../../../mcp-servers/session-mcp-tools'
import type { Boot } from '../../../herdr/terminal'

// Use private, per-process config files. Profiles keep instructions and MCP credentials out of argv.
async function configFile(directory: string, filename: string, contents: string, args: string[]) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, filename)
  const file = await open(path, 'wx', 0o600)
  const dispose = async () => {
    await unlink(path).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    })
  }
  try {
    await file.writeFile(contents)
  } catch (error) {
    await dispose()
    throw error
  } finally {
    await file.close()
  }
  return { args, dispose }
}

export function nativeConfig(
  boot: Boot,
  tools: SessionMcpTools,
  commandEnv: Record<string, string>,
  instructions: string | null
) {
  const name = `orca-${randomUUID()}`
  if (boot.agent === 'codex') {
    return async () => {
      const home = boot.env.CODEX_HOME || join(homedir(), '.codex')
      const config = codexBotToolsThreadConfig(
        tools,
        tools.servers.length ? await readCodexStdioToolNames(home) : new Set(),
        boot.sessionId
      )
      const servers = Object.fromEntries(
        tools.servers.flatMap((server) => {
          const prefix = `mcp_servers.${server.name}.`
          const entries = Object.entries(config).filter(
            ([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('.')
          )
          return entries.length
            ? [
                [
                  server.name,
                  Object.fromEntries(
                    entries.map(([key, value]) => [key.slice(prefix.length), value])
                  )
                ]
              ]
            : []
        })
      )
      const profile = stringify({
        ...(instructions ? { developer_instructions: instructions } : {}),
        shell_environment_policy: { set: commandEnv },
        ...(Object.keys(servers).length ? { mcp_servers: servers } : {})
      })
      return configFile(home, `${name}.config.toml`, profile, ['--profile', name])
    }
  }
  const root = boot.stateDirectory
  if (boot.agent === 'claude' && root && tools.servers.length) {
    return async () => {
      const dir = join(root, 'herdr-config')
      const body = JSON.stringify({ mcpServers: await claudeServerConfigs(tools.servers) })
      return configFile(dir, `${name}.json`, body, ['--mcp-config', join(dir, `${name}.json`)])
    }
  }
  return undefined
}
