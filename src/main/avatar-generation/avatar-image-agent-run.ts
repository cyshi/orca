import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AvatarGenerationFailure,
  AvatarImageAgent,
  GeneratedAvatarImage
} from '#shared/avatar-generation/avatar-generation-contract'
import { HerdrSession } from '../herdr/gateway'
import { generationHome } from '../herdr/generate'
import { nativeSessionId } from '../herdr/route'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { readOwnedAntigravityAvatarImage } from './antigravity-avatar-conversation-cleanup'
import { snapshotAntigravityPreRun } from './antigravity-avatar-conversation-containment'
import {
  containedAvatarImagesInDirectory,
  readContainedAvatarImage
} from './avatar-image-file-read'

export type AvatarRunOutcome =
  | { ok: true; image: GeneratedAvatarImage }
  | { ok: false; error: AvatarGenerationFailure }

// Only inspect the directory established by the native session, never paths in model text.
async function codexImage(id: string, home: string) {
  const files = await containedAvatarImagesInDirectory(join(home, 'generated_images', id))
  for (const file of files) {
    const image = await readContainedAvatarImage(file).catch(() => null)
    if (image) {
      return image
    }
  }
  return null
}

export async function runAvatarImageAgent(input: {
  agent: AvatarImageAgent
  prompt: string
  env: NodeJS.ProcessEnv | undefined
  signal: AbortSignal
}): Promise<AvatarRunOutcome> {
  const { agent, prompt, env } = input
  if (input.signal.aborted) {
    return { ok: false, error: 'canceled' }
  }
  if (agent === 'grok') {
    return { ok: false, error: 'failed' }
  }
  const deadline = AbortSignal.timeout(240000)
  const signal = AbortSignal.any([input.signal, deadline])
  const id = randomUUID()
  const root = getProfileUserDataPath()
  try {
    const snapshot = agent === 'antigravity' ? await snapshotAntigravityPreRun(env) : null
    if (snapshot && !snapshot.ok) {
      return { ok: false, error: 'failed' }
    }
    const session = await HerdrSession.open(
      {
        sessionId: id,
        agent,
        stateDirectory: root,
        cwd: root,
        signal,
        readOnly: true,
        env: generationHome(env)
      },
      'avatar'
    )
    try {
      const thread = agent === 'codex' ? await session.conversation() : undefined
      const result = await session.turn(
        id,
        `Generate one avatar with the native image tool. Do not run commands. ${prompt}`,
        () => {
          throw new Error('Unexpected approval')
        },
        signal,
        () => {}
      )
      const source = thread ?? session.capturedConversation()
      if (!source || !nativeSessionId.test(source) || /\bREFUSED\b/.test(result)) {
        return { ok: false, error: 'no-image' }
      }
      const image = snapshot
        ? await readOwnedAntigravityAvatarImage(
            snapshot,
            snapshot.ok && !snapshot.preExistingIds.has(source.toLowerCase()) ? [source] : []
          )
        : await codexImage(
            source,
            env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
          )
      signal.throwIfAborted()
      return image ? { ok: true, image } : { ok: false, error: 'no-image' }
    } finally {
      await session.close()
    }
  } catch {
    return {
      ok: false,
      error: input.signal.aborted ? 'canceled' : deadline.aborted ? 'timed-out' : 'failed'
    }
  }
}
