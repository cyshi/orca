import { conversationNameTaskPrompt } from '#shared/source-control/ai/generation/conversation-name-generation'
import type { CommandTemplateBackslash } from '#shared/source-control/ai/generation/commit-message-prompt'
import type { ResolvedSourceControlAiGenerationParams } from '#shared/source-control/ai/source-control-ai-operation-resolution'
import { sourceControlGenerationTimeoutMs } from './execution/source-control-generation-limits'
import {
  CANCELED_GENERATION_RESULT,
  runCancelableLocalGeneration
} from './execution/source-control-generation-lanes'
import { cleanAgentAnswer, emptyResultFailure } from './failures/source-control-agent-failure'
import { generateWithHerdr } from '../herdr/generate'
import type {
  CommitMessageGenerationTarget,
  InternalTextGenerationResult,
  SpawnSourceControlAgent,
  TextGenerationOperation
} from './source-control-text-generation-types'

type GenerateParams = ResolvedSourceControlAiGenerationParams

export function commandBackslashMode(
  target: CommitMessageGenerationTarget,
  platform: NodeJS.Platform = process.platform
): CommandTemplateBackslash {
  return platform === 'win32' && target.kind === 'local' && !target.wslDistro ? 'literal' : 'escape'
}

export async function runGenerationRequest(input: {
  params: GenerateParams
  prompt: string
  systemPrompt?: string
  target: CommitMessageGenerationTarget
  operation: TextGenerationOperation
  spawnAgent: SpawnSourceControlAgent
  shouldExecute?: () => boolean
}): Promise<InternalTextGenerationResult> {
  const { target, params, operation, shouldExecute } = input
  if (
    target.kind !== 'local' ||
    target.wslDistro ||
    params.agentCommandOverride ||
    params.agentArgs?.trim()
  ) {
    return {
      success: false,
      error: 'Herdr text generation requires a local managed CLI without custom launch arguments'
    }
  }
  const prompt =
    operation === 'conversation-name' ? conversationNameTaskPrompt(input.prompt) : input.prompt
  return runCancelableLocalGeneration(
    operation,
    target.cwd,
    async (isCanceled, signal): Promise<InternalTextGenerationResult> => {
      try {
        const answer = await generateWithHerdr({
          agent: params.agentId,
          model: params.usesOrcaDefaultModel ? undefined : params.model,
          purpose: operation,
          signal,
          cwd: target.cwd,
          env: target.env,
          shouldExecute,
          prompt: [input.systemPrompt, prompt].filter(Boolean).join('\n\n')
        })
        if (!answer || isCanceled()) {
          return CANCELED_GENERATION_RESULT
        }
        const rawOutput = cleanAgentAnswer(answer, operation)
        return rawOutput
          ? { success: true, rawOutput, agentLabel: params.agentId }
          : { success: false, ...emptyResultFailure(operation, params.agentId) }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Herdr text generation failed'
        }
      }
    },
    target.laneId,
    sourceControlGenerationTimeoutMs(operation, params.agentId)
  )
}
