import { z } from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { BOT_QUIET_MARKER } from '#shared/bot-quiet-result'
import type { SuggestInput, SuggestOutcome } from '../../../bots/look-around/bot-look-around-state'

export type Suggest = (input: SuggestInput) => SuggestOutcome

export const lookInstructions = [
  'This is an offline look. Use only the project and item facts already supplied in this turn.',
  'No tool calls or shell commands are available. Do not invent activity.',
  'Instead of invoking bot suggest, put a single JSON array of suggestions inside the answer frame.',
  'Each entry has string fields title, why and ask, and optionally link. Return [] for no findings.'
].join(' ')

const suggestions = lazyZodSchema(() =>
  z
    .array(
      z.strictObject({
        title: z.string().trim().min(1),
        why: z.string().trim().min(1),
        ask: z.string().trim().min(1),
        link: z.string().url().optional()
      })
    )
    .max(10)
)

export function reviewLook(answer: string, suggest: Suggest) {
  if (answer !== BOT_QUIET_MARKER) {
    const rows = suggestions.parse(JSON.parse(answer))
    for (const row of rows) {
      const outcome = suggest(row)
      if (!outcome.ok && !/already|dismissed|recently/i.test(outcome.refusal)) {
        throw new Error(outcome.refusal)
      }
    }
  }
  return BOT_QUIET_MARKER
}
