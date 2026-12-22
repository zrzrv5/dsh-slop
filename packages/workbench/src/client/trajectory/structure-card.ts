import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/client'
import { CARD_KEY, type StructureCard } from '../../structure.ts'

export const CARD_NODE = 'slop-structure'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'slop-structure': StructureCard
  }
}

/** The card that a finished call of the structure tool left in the session. */
export function structureCard(meta: unknown): StructureCard | undefined {
  const card = typeof meta === 'object' && meta !== null && CARD_KEY in meta ? meta[CARD_KEY] as Partial<StructureCard> | null : undefined
  return typeof card?.view?.path === 'string' && Array.isArray(card.snapshot) ? card as StructureCard : undefined
}

/**
 * The structure is an answer for the user, not a step of the work. A node of its own keeps it on screen when DSH
 * folds the tool calls of a finished turn; the call itself keeps DSH's ordinary row.
 */
export const structureCardDefinition: ConversationNodeDefinition<{ readonly card: StructureCard; readonly seq: number }> = {
  kind: CARD_NODE,
  target: 'chat',
  match: event => {
    if (event.type === 'tool/ptc-dispatch') return structureCard(event.data.meta) === undefined ? null : { id: String(event.data.subCallId), role: 'start' }
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append' || structureCard(event.data.meta) === undefined) return null
    return { id: String(event.data.message.source.callId), role: 'start' }
  },
  start: (_context, { event }) => {
    const card = event.type === 'tool/result' || event.type === 'tool/ptc-dispatch' ? structureCard(event.data.meta) : undefined
    if (card === undefined) throw new Error('A structure card needs the result of its tool')
    return { card, seq: event.seq }
  },
  update: context => context.state,
  buildViewNode: context => context.state === undefined ? null : ({
    key: context.key, kind: CARD_NODE, id: context.id, target: 'chat',
    anchorSeq: context.state.seq + 0.01,
    location: context.start?.location ?? { kind: 'unresolved' },
    visibility: 'visible', groupTree: 'turn',
    data: context.state.card,
  }),
}
