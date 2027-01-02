import type { AgentJournalApprovalItem } from '#shared/agent-session/journal/agent-session-journal-types'
import {
  codexProviderHandle,
  claudeProviderHandle
} from '#shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import type { AgentSessionProviderHandleLink } from '#shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { randomUUID } from 'node:crypto'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '#shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalItemIdentity } from '#shared/agent-session/journal/agent-session-journal-identity'
import type {
  StructuredAgentSessionAcquireInput,
  StructuredAgentSessionAdapter
} from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { liveInputNotDelivered } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-dispatch-input'
import {
  withInputOffer,
  admitStructuredAgentSessionInput
} from '../../../native-chat/agent-session-wire/delivery/structured-agent-session-input-admission'
import type {
  StructuredAgentAdapterContext,
  StructuredAgentRuntimeAdapter
} from '../installation/structured-agent-runtime-registration-types'
import { readProcessStartTimeMs } from '../ownership/agent-session-process-identity-probe'
import { HerdrSession } from '../../../herdr/gateway'
import { reviewLook, type Suggest, lookInstructions } from './look'
import type { Approval, Boot } from '../../../herdr/terminal'

type Turn = {
  id: string
  handedOff: Promise<void>
  sent?: boolean
  stop: AbortController
  pending?: { key: string; prompt: Approval }
  finished?: Promise<void>
}
type Session = {
  terminal: HerdrSession
  suggest?: Suggest
  link?: AgentSessionProviderHandleLink
  generation: string
  fence: number
  instructions: string | null
  events: NonNullable<StructuredAgentSessionAcquireInput['events']>
  turn?: Turn
  stopping?: boolean
  watch: AbortController
}
type Prepare = (
  input: StructuredAgentSessionAcquireInput
) => Promise<Boot & { instructions: string | null; purpose: string; suggest?: Suggest }>

export function createHerdrAdapter(
  prepare: Prepare,
  gateway = HerdrSession,
  deliver?: StructuredAgentAdapterContext['deliverLifecycle']
): StructuredAgentRuntimeAdapter {
  const sessions = new Map<string, Session>()
  const opening = new Set<string>()
  const current = (id: string, fence: number) => {
    const session = sessions.get(id)
    if (!session || session.fence !== fence) {
      throw new Error('Stale Herdr session lease')
    }
    return session
  }
  const close = async (id: string) => {
    const session = sessions.get(id)
    if (!session) {
      return true
    }
    session.stopping = true
    session.watch.abort()
    session.turn?.stop.abort()
    await session.turn?.finished
    await session.terminal.close()
    sessions.delete(id)
    return true
  }
  const cancel: StructuredAgentSessionAdapter['cancelTurn'] = async (input) => {
    const session = current(input.sessionId, input.fence)
    const turn = session.turn
    if (!turn || (input.turnId && input.turnId !== turn.id)) {
      return { cancelled: false }
    }
    if (input.resolveLiveTurnId && (await input.resolveLiveTurnId()) !== turn.id) {
      return { cancelled: false }
    }
    // Herdr can publish working before the send RPC acknowledges the keystrokes.
    // Drain that single write so an immediate Stop cannot strand a later submission.
    await turn.handedOff
    if (session.turn !== turn) {
      return { cancelled: false }
    }
    session.stopping = true
    turn.stop.abort()
    const stopped = turn.sent && (await session.terminal.interrupt().catch(() => false))
    if (!stopped) {
      await close(input.sessionId)
      deliver?.({
        type: 'ended',
        cause: 'requested-close',
        reason: 'Native interrupt could not be confirmed',
        sessionId: input.sessionId,
        fence: session.fence,
        acquisitionGeneration: session.generation
      })
    }
    await turn.finished
    session.stopping = false
    return { cancelled: true, turnId: turn.id }
  }
  return {
    supportsLocation: (location) => !location.wslDistro,
    acquire: async (input) => acquire(input, prepare, gateway, sessions, opening, deliver),
    async open(input) {
      const session = current(input.sessionId, input.fence)
      if (session.generation !== input.acquisitionGeneration) {
        throw new Error('Stale Herdr acquisition')
      }
      input.signal.throwIfAborted()
      await session.terminal.inspect()
      return {
        link: session.link,
        reportedOptions: {},
        steering: 'queue',
        startupPermissionMode: 'ask'
      }
    },
    liveTurnId: (id) => sessions.get(id)?.turn?.id ?? null,
    steeringMode: () => 'queue',
    holdsLiveProviderProcess: (id, generation) => sessions.get(id)?.generation === generation,
    dispatch: herdrDispatch(current, sessions),
    async answerPrompt(input) {
      const turn = current(input.sessionId, input.fence).turn
      const pending = turn?.pending
      const response = input.response
      if (
        !turn ||
        !pending ||
        input.kind !== 'approval' ||
        pending.key !== input.itemId ||
        response.kind !== 'option' ||
        !['once', 'deny'].includes(response.optionId)
      ) {
        throw new Error('Unknown Herdr approval')
      }
      await pending.prompt.decide(response.optionId === 'once', input.commit)
      if (turn.pending === pending) {
        delete turn.pending
      }
      input.handedOff?.([input.itemId])
    },
    setOption: async () => {
      throw new Error('Change native CLI options before launch')
    },
    cancelTurn: cancel,
    interruptTurn: cancel,
    supportsTurnInterrupt: () => true,
    releaseAcquisition: ({ sessionId }) => close(sessionId),
    closeSession: close,
    forceCloseSession: close,
    disposeSession: close,
    closeAll: async () => {
      await Promise.all([...sessions.keys()].map(close))
    }
  }
}

async function acquire(
  input: StructuredAgentSessionAcquireInput,
  prepare: Prepare,
  gateway: typeof HerdrSession,
  sessions: Map<string, Session>,
  opening: Set<string>,
  deliver?: StructuredAgentAdapterContext['deliverLifecycle']
): ReturnType<StructuredAgentRuntimeAdapter['acquire']> {
  const id = input.identity.sessionId
  const events = input.events
  if (!events || sessions.has(id) || opening.has(id)) {
    throw new Error('Unavailable Herdr session')
  }
  opening.add(id)
  try {
    const boot = await prepare(input)
    const terminal = await gateway.open(boot, boot.purpose)
    try {
      const processIdentity = {
        hostId: input.identity.hostId,
        pid: terminal.pid,
        processStartTimeMs: await readProcessStartTimeMs(terminal.pid),
        spawnToken: input.spawnToken
      }
      await input.onSpawned?.(processIdentity)
      input.signal?.throwIfAborted()
      const nativeId = await terminal.conversation(boot.resume)
      if (boot.stateDirectory && !nativeId) {
        throw new Error('Could not prove the native conversation')
      }
      const link: AgentSessionProviderHandleLink | undefined = nativeId
        ? {
            linkId: randomUUID(),
            observedAt: Date.now(),
            mintedAtFence: input.fence,
            origin: boot.resume ? (boot.adopting ? 'adopted' : 'resumed') : 'created',
            handle:
              boot.agent === 'codex'
                ? codexProviderHandle(nativeId)
                : boot.agent === 'claude'
                  ? claudeProviderHandle(nativeId, null)
                  : { agent: 'antigravity', transport: 'acp', nativeId }
          }
        : undefined
      const generation = randomUUID()
      const watch = new AbortController()
      const session: Session = {
        terminal,
        link,
        generation,
        fence: input.fence,
        instructions: boot.instructions,
        suggest: boot.suggest,
        events,
        watch
      }
      sessions.set(id, session)
      if (deliver) {
        void terminal
          .untilExit(watch.signal)
          .then(async () => {
            if (watch.signal.aborted || sessions.get(id) !== session) {
              return
            }
            session.turn?.stop.abort()
            await session.turn?.finished
            if (watch.signal.aborted || sessions.get(id) !== session) {
              return
            }
            sessions.delete(id)
            deliver({
              type: 'ended',
              cause: 'unexpected-exit',
              reason: 'Native CLI exited',
              sessionId: id,
              fence: input.fence,
              acquisitionGeneration: generation
            })
            await terminal.close()
          })
          .catch(() => {
            /* A dropped subscription cannot prove an exit. Each send also checks identity. */
          })
      }
      return {
        process: processIdentity,
        acquisitionGeneration: generation,
        launchAccount: terminal.reattached ? { kind: 'kept' } : { kind: 'untracked' }
      }
    } catch (error) {
      if (!terminal.reattached) {
        await terminal.close()
      }
      throw error
    }
  } finally {
    opening.delete(id)
  }
}

function herdrDispatch(
  current: (id: string, fence: number) => Session,
  sessions: Map<string, Session>
): StructuredAgentRuntimeAdapter['dispatch'] {
  return withInputOffer(async (input) => {
    const session = current(input.sessionId, input.fence)
    if (
      session.stopping ||
      session.turn ||
      input.liveTurnId ||
      input.body.blocks.some((block) => block.type !== 'text')
    ) {
      return liveInputNotDelivered()
    }
    const text = input.body.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    if (!text.trim()) {
      return liveInputNotDelivered()
    }
    await input.beforeDispatch?.()
    const { terminal, events } = session
    const identity = (): AgentJournalItemIdentity => ({
      provider: 'legacy',
      agent: terminal.agent,
      sessionId: input.sessionId,
      recordId: randomUUID()
    })
    const root = identity()
    const handoff = Promise.withResolvers<void>()
    const turn: Turn = {
      id: agentJournalItemKey(root),
      stop: new AbortController(),
      handedOff: handoff.promise
    }
    const options = { turnScope: { kind: 'turn' as const, turnItemId: turn.id } }
    const lifecycle = { turnScope: { kind: 'thread' as const }, lifecycle: true }
    const running = {
      kind: 'turn' as const,
      state: 'running' as const,
      turnId: turn.id,
      // The client submission already owns the user message. Herdr has no provider echo.
      userItemId: agentJournalSubmissionKey(input.clientMessageId),
      startedAt: Date.now()
    }
    const prompt = (approval: Approval) => {
      const request = identity()
      turn.pending = { key: agentJournalItemKey(request), prompt: approval }
      const card: AgentJournalApprovalItem = {
        kind: 'approval',
        personOnly: true,
        title: `${terminal.agent} · Herdr ${terminal.id}`,
        detail: approval.detail,
        options: [
          ...(approval.allowOnce
            ? [{ id: 'once', label: 'Allow once', intent: 'allow_once' as const }]
            : []),
          { id: 'deny', label: 'Stop', intent: 'reject_once' }
        ],
        resolution: {
          state: 'pending',
          selectedOptionId: null,
          resolvedAt: null,
          resolvedBy: null
        }
      }
      events.appendItem(request, card, options)
      events.publish()
      return () => {
        if (turn.pending?.prompt !== approval) {
          return
        }
        delete turn.pending
        events.appendItem(
          request,
          {
            ...card,
            resolution: {
              state: 'cancelled',
              selectedOptionId: null,
              resolvedAt: Date.now(),
              resolvedBy: null,
              cancelCause: 'superseded'
            }
          },
          options
        )
        events.publish()
      }
    }
    let failure = 'Native input delivery is unconfirmed'
    await admitStructuredAgentSessionInput(input.admitFreshInput, () => {
      input.signal?.throwIfAborted()
      if (
        session.stopping ||
        session.turn ||
        input.isCurrent?.() === false ||
        sessions.get(input.sessionId) !== session
      ) {
        throw new Error('Lost Herdr session')
      }
      session.turn = turn
      const message = [session.instructions, text, session.suggest ? lookInstructions : null]
        .filter(Boolean)
        .join('\n\n')
      turn.finished = terminal
        .turn(input.clientMessageId, message, prompt, turn.stop.signal, () => {
          turn.sent = true
          session.instructions = null
          events.appendItem(root, running, lifecycle)
          events.publish()
          handoff.resolve()
        })
        .then((answer) => (session.suggest ? reviewLook(answer, session.suggest) : answer))
        .then(
          (answer) => {
            events.appendItem(
              identity(),
              { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: answer }] },
              options
            )
            return 'success' as const
          },
          (error: unknown) => {
            if (!turn.sent) {
              if (error instanceof Error) {
                failure = error.message
              }
              return 'failure' as const
            }
            if (turn.stop.signal.aborted) {
              return 'cancellation' as const
            }
            events.appendItem(
              identity(),
              {
                kind: 'message',
                role: 'system',
                blocks: [
                  {
                    type: 'text',
                    text: error instanceof Error ? error.message : 'Herdr turn failed'
                  }
                ]
              },
              options
            )
            return 'failure' as const
          }
        )
        .then((outcome) => {
          if (session.turn === turn) {
            delete session.turn
          }
          if (!turn.sent) {
            return
          }
          events.appendItem(
            root,
            { ...running, state: 'completed', completedAt: Date.now(), outcome },
            lifecycle
          )
          events.publish()
        })
        .finally(() => handoff.resolve())
    })
    await handoff.promise
    if (!turn.sent) {
      return { state: 'unknown', reason: failure }
    }
    return {
      state: 'accepted',
      providerIdentity: { provider: 'orca', clientMessageId: input.clientMessageId }
    }
  })
}
