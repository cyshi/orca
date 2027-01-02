import { usesHerdr } from '../herdr/route'
import type { RuntimeTerminalCreate } from '../../shared/terminal/runtime/runtime-terminal-create-contract'
import { decideAgentLaunchIntentMode } from './agent-launch-intent-mode'
import { assertAgentPromptRequestActive } from '../runtime/terminal/input/agent-prompt-signals'
import { parsePaneKey } from '../../shared/workspace-layout/stable-pane-id'
import {
  type AgentLaunchResult,
  withoutReservedAgentCreateFields,
  type AgentLaunchModeReceipt
} from '../../shared/agent-launch/contracts/agent-launch-intent'
import {
  combineLaunchWarnings,
  ignoredStructuredLaunchInputsWarning
} from './agent-launch-warnings'
import {
  launchPromptCreateInputs,
  promptReceipt,
  settledAtCreation,
  settleLaunchPromptDisposal
} from './agent-launch-prompt-delivery'
import { AgentLaunchSurfaceUnavailableError } from './agent-launch-surface-refusal'
import {
  resolveAgentLaunchModeOnHost,
  type AgentLaunchModeSettlement,
  DEFAULT_LAUNCH_VOCABULARY
} from './agent-launch-mode'

import { createLaunchPromptInputs, createdWorkspaceReport } from './agent-launch-legacy-host'
import type {
  AgentLaunchStructuredSurface,
  AgentLaunchWorkspaceFactory
} from './agent-launch-surface-factories'
import type { AgentLaunchExecution, AgentLaunchSurfaceExecution } from './agent-launch-execution'
import {
  beginCreatedWorkspaceLaunch,
  recoverCreatedWorkspace
} from './agent-launch-created-workspace'

import { opening, type AgentLaunchOpening } from './agent-launch-opening'

export type { AgentLaunchExecution } from './agent-launch-execution'

export async function executeAgentLaunch(
  execution: AgentLaunchExecution
): Promise<AgentLaunchResult> {
  const settled = await (await openAgentLaunch(execution)).settlement
  if (settled.status === 'rejected') {
    throw settled.reason
  }
  return settled.value
}

/** Resolve once the surface is published; prompt delivery continues in `settlement`. */
export async function openAgentLaunch(
  execution: AgentLaunchExecution
): Promise<AgentLaunchOpening> {
  const { intent, runtime } = execution
  const vocabulary = execution.vocabulary ?? DEFAULT_LAUNCH_VOCABULARY
  const preflight = execution.decidedMode ?? decideAgentLaunchIntentMode(execution)
  if (
    !usesHerdr(intent.agent) ||
    preflight.mode !== 'structured' ||
    intent.reuseTerminal ||
    (intent.target.kind === 'existing' && intent.target.connectionId) ||
    execution.promptPolicy === 'legacy-host'
  ) {
    throw new AgentLaunchSurfaceUnavailableError('Herdr requires a supported local agent session')
  }
  // A caller's own preparation (intent resolution) may have outlived its request.
  assertAgentPromptRequestActive(execution.signal)
  const launch =
    (intent.target.kind === 'create-worktree' && preflight.mode === 'structured') ||
    intent.target.kind === 'create-folder-workspace'
      ? beginCreatedWorkspaceLaunch(runtime, intent.agent)
      : undefined
  let placed: Awaited<ReturnType<typeof resolveWorkspace>> | undefined
  let surfacePublished = false
  let recoverableWorktreeId: string | undefined
  try {
    placed = await resolveWorkspace(execution, launch?.onWorkspaceCreated)
    if (placed.connectionId || placed.startupTerminalHandle) {
      throw new Error('Unexpected unmanaged startup terminal')
    }
    // Recover a created workspace on cancellation before an agent exists.
    recoverableWorktreeId = execution.signal?.aborted ? placed.worktreeId : undefined
    assertAgentPromptRequestActive(execution.signal)
    const settlement: AgentLaunchModeSettlement = {
      phase: intent.target.kind === 'existing' ? 'before-effects' : 'created-workspace',
      agent: intent.agent,
      workspacePath: placed.workspacePath,
      cwd: intent.cwd
    }
    execution.onStage?.('mode_settle')
    const settled =
      execution.decidedMode && intent.target.kind === 'existing'
        ? preflight
        : await resolveAgentLaunchModeOnHost(
            runtime,
            preflight,
            { worktreeId: placed.worktreeId },
            intent.agent,
            vocabulary,
            settlement
          )

    execution.onStage?.('surface_create')
    recoverableWorktreeId = placed.worktreeId
    assertAgentPromptRequestActive(execution.signal)
    const created = await createSurface(execution, placed, settled)
    // Create warnings are untyped strings, so startup-failure warnings may remain stale after recovery.
    const warning = combineLaunchWarnings(placed.warning, created.warning)
    const surface = published(execution, {
      outcome: created.outcome,
      worktreeId: placed.worktreeId,
      receipt: settled,
      ...createdWorkspaceReport({ warning, setupTrustMismatch: placed.setupTrustMismatch }),
      ...promptReceipt(intent, settledAtCreation(intent, created))
    })
    surfacePublished = true
    launch?.release()
    return opening(
      surface,
      async () => ({
        ...surface,
        ...promptReceipt(intent, await settleLaunchPromptDisposal(execution, created))
      }),
      created.terminalCreation
    )
  } catch (error) {
    const createdWorktreeId = recoverableWorktreeId ?? launch?.createdWorktreeId()
    if (!surfacePublished && intent.target.kind !== 'existing' && createdWorktreeId) {
      await recoverCreatedWorkspace(execution.workspaces, createdWorktreeId)
    }
    throw error
  } finally {
    launch?.release()
  }
}

function published(execution: AgentLaunchExecution, surface: AgentLaunchResult): AgentLaunchResult {
  execution.onSurfacePublished?.(surface)
  return surface
}

async function resolveWorkspace(
  execution: AgentLaunchExecution,
  onWorkspaceCreated?: (worktreeId: string) => void
): Promise<Awaited<ReturnType<AgentLaunchWorkspaceFactory['createWorktree']>>> {
  const { intent } = execution
  if (intent.target.kind === 'existing') {
    const { worktree: worktreeId, connectionId, workspacePath } = intent.target
    return { worktreeId, connectionId, workspacePath, startupTerminalHandle: undefined }
  }
  const workspaces = execution.workspaces
  if (!workspaces) {
    throw new Error('agent_launch_workspace_factory_required')
  }
  execution.onStage?.('worktree_create')
  const createWorkspace =
    intent.target.kind === 'create-folder-workspace'
      ? workspaces.createFolderWorkspace?.bind(workspaces)
      : workspaces.createWorktree.bind(workspaces)
  if (!createWorkspace) {
    throw new Error('agent_launch_workspace_factory_required')
  }
  const created = await createWorkspace({
    // Reserved fields must come from the launch intent, not a stale create payload.
    create: withoutReservedAgentCreateFields(intent.target.create),
    ...(onWorkspaceCreated ? { onWorkspaceCreated } : {}),
    promisedAgentChat: true,
    startupAgent: undefined,
    ...createLaunchPromptInputs(execution, 'structured')
  })
  // Without a startup terminal, no command carried the prompt; delivery is still owed.
  const { promptRodeLaunchCommand, ...rest } = created
  return rest.startupTerminalHandle && promptRodeLaunchCommand
    ? { ...rest, promptRodeLaunchCommand: true }
    : rest
}

/** Keep the structured create receipt for prompt settlement. */
export type CreatedSurface = {
  outcome: AgentLaunchResult['outcome']
  warning?: string
  terminalCreation?: RuntimeTerminalCreate
  structured?: AgentLaunchStructuredSurface
  promptRodeLaunchCommand?: boolean
}

async function createSurface(
  execution: AgentLaunchSurfaceExecution,
  workspace: { worktreeId: string; connectionId?: string | null },
  settled: AgentLaunchModeReceipt
): Promise<CreatedSurface> {
  const { intent, surfaces } = execution
  if (settled.mode === 'structured') {
    const reservedTabId = intent.paneKey ? parsePaneKey(intent.paneKey)?.tabId : undefined
    const session = await surfaces.createStructuredSession({
      worktreeId: workspace.worktreeId,
      agent: intent.agent,
      ...(intent.sessionOptions ? { options: intent.sessionOptions } : {}),
      ...(intent.chatOptions ? { chatOptions: intent.chatOptions } : {}),
      ...(intent.sessionId ? { sessionId: intent.sessionId } : {}),
      ...(reservedTabId ? { tabId: reservedTabId } : {}),
      ...launchPromptCreateInputs(intent, execution.signal)
    })
    return {
      outcome: {
        kind: 'structured',
        sessionId: session.sessionId,
        handle: session.handle,
        ...(session.tabId ? { tabId: session.tabId } : {})
      },
      structured: session,
      ...ignoredStructuredLaunchInputsWarning(intent)
    }
  }
  throw new Error('Cannot downgrade a Herdr agent to an unmanaged terminal')
}
