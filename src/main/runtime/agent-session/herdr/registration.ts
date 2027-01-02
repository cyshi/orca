import { nativeConfig } from './native-config'
import { agentOwnMcpServerNames } from '../../../mcp-servers/agent-own-mcp-server-names'
import { deliverHostMcpServers } from '../../../mcp-servers/session-host-mcp-delivery'
import { SessionMcpTools, withSessionMcpToolsEnv } from '../../../mcp-servers/session-mcp-tools'
import type { Boot } from '../../../herdr/terminal'
import { linkedSkillsSection } from '../../../native-chat/native-chat-skill-roots'
import type { StructuredAgentDefinition } from '../../../native-chat/agent-session-wire/providers/structured-agent-definition'
import type {
  StructuredAgentAdapterContext,
  StructuredAgentRuntimeAdapter
} from '../installation/structured-agent-runtime-registration-types'
import {
  composeStructuredLaunch,
  structuredAgentLaunchSources
} from '../launch/structured-agent-launch-composition'
import { createHerdrAdapter } from './adapter'
import { usesHerdr } from '../../../herdr/route'

export function nativeRegistration(
  definition: StructuredAgentDefinition,
  context: StructuredAgentAdapterContext
): { definition: StructuredAgentDefinition; adapter: StructuredAgentRuntimeAdapter } | undefined {
  const agent = definition.agent
  if (!usesHerdr(agent)) {
    return undefined
  }
  const resolve = composeStructuredLaunch<{ instructions: string | null; tools: SessionMcpTools }>(
    definition,
    structuredAgentLaunchSources(context),
    async (basis) => {
      if (basis.readOnly) {
        throw new Error('Native CLI cannot enforce this restricted Bot tool policy')
      }
      const linked = await basis.linkedSkills()
      const home = basis.record.accountHome
      const env = { ...basis.launchEnv() }
      if (home && 'variable' in home && home.path) {
        env[home.variable] = home.path
      }
      const cwd = await basis.launchDirectory()
      const tools =
        agent === 'antigravity'
          ? SessionMcpTools.none
          : await deliverHostMcpServers(
              basis.record.sessionId,
              agent,
              await basis.toolServers(false),
              async () =>
                agentOwnMcpServerNames(agent, { ...(await basis.environment()), ...env }, cwd)
            )
      return {
        launch: {
          instructions: await basis.instructions(linkedSkillsSection(linked, linked.projects)),
          tools
        },
        env: withSessionMcpToolsEnv(env, tools),
        commandEnv: tools.commandEnv,
        inheritedEnvToDelete: []
      }
    }
  )
  const adapter = createHerdrAdapter(
    async (input) => {
      if (input.launch?.location.wslDistro || input.targetAccount) {
        throw new Error('Unsupported Herdr execution location or account switch')
      }
      const launch = await resolve(input)
      const env = { ...launch.env }
      for (const key of launch.envToDelete) {
        if (!Object.hasOwn(env, key)) {
          env[key] = ''
        }
      }
      const boot: Boot = {
        agent,
        adopting:
          context.store.getRecord(input.identity.sessionId)?.providerHandleChain.length === 0,
        stateDirectory: context.deps.stateDirectory,
        sessionId: input.identity.sessionId,
        cwd: launch.cwd,
        env,
        model: input.options?.model,
        resume: input.identity.providerHandle?.nativeId,
        signal: input.signal
      }
      return {
        ...boot,
        instructions: agent === 'codex' ? null : launch.instructions,
        config: nativeConfig(boot, launch.tools, launch.commandEnv ?? {}, launch.instructions)
      }
    },
    undefined,
    context.deliverLifecycle
  )

  return {
    definition: {
      ...definition,
      permissionModes: ['ask'],
      capabilities: {
        rewind: false,
        compact: false,
        threadGoal: false,
        contextUsage: false,
        imagePrompts: false,
        steering: 'queue',
        approvalEnforcement: 'provider'
      }
    },
    adapter
  }
}
