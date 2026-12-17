import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { onTestFinished } from 'vitest'
import { registerQueueDeliveryProjection } from '../src/queue-delivery-projection.ts'


export async function nativeAgentFixture(cwd = '/tmp', persistence?: { root: string; resume?: boolean }) {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(LlmRuntime)
  if (persistence !== undefined) await ctx.plugin(JsonlSessionPersistence, { root: persistence.root, compression: 'none' })
  await ctx.plugin(AgentLoop)
  const presets = await ctx.sessionProjections.register({ key: 'agentPreset', stateVersion: 1, stateSchema: z.string().nullable(), init: () => 'standard', apply: state => state })
  // The preset registry owns this read in a real Host; the fixture stands in for its public method.
  ctx.provide('agentPresets', { presetForSession: (session: Session) => presets.stateOf(session) })
  const delivery = await registerQueueDeliveryProjection(ctx)
  const deliveryState = (session: Session) => delivery.stateOf(session)
  const owned = persistence?.resume === true ? await ctx.agents.resume({ resumeSessionId: SessionId('queue-inbox-proof') }) : await ctx.agents.create({ sessionId: SessionId('queue-inbox-proof'), meta: { cwd, agentPreset: 'standard' } })
  onTestFinished(async () => { await owned.dispose(); await ctx.fiber.dispose() })
  return { ctx, agent: owned.agent, deliveryState, dispose: async () => { await owned.dispose(); await ctx.fiber.dispose() } }
}
