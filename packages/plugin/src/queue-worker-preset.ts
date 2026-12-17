import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export const inject = ['tools']
export const Config = z.object({ target: z.union(['local', 'machine']).required() })
export interface Config { target: 'local' | 'machine' }

/** The one inherited tool a worker may use to observe its target. */
function observationTool(target: Config['target']): string {
  return target === 'machine' ? 'slop_machine_shell' : 'bash'
}

/** Preset-owned restrictions also apply when a completed worker is resumed. */
export function apply(ctx: Context, config: Config): void {
  // Creation listeners finish before the first turn. Apply at the Agent layer,
  // where preset tools are inherited and can be restricted by their names.
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: [observationTool(config.target)] })
  })
}

export function queueWorkerPreset(target: 'local' | 'machine'): string {
  return `slop-queue-query-${target}`
}

export async function registerQueueWorkerPresets(ctx: Context): Promise<void> {
  for (const target of ['local', 'machine'] as const) {
    await ctx.effect(() => ctx.agentPresets.register({
      id: queueWorkerPreset(target),
      name: `Queue query (${target})`,
      description: 'Restricted scheduler/status query worker.',
      plugins: [
        { name: '@dsh-slop/plugin/queue-worker-preset', config: { target } },
        // A restriction cannot mask tools other plugins attach to the Agent's
        // own scope (DSH 0.3 CUA adds cua_run_code to every Agent); this root
        // declares only the observation tool and the subagent's own result tool.
        { name: '@deepseek-ai/dsh-tool-registry-native', config: { allow: [observationTool(target), 'structured_output'] } },
        ...(target === 'local' ? [{ name: '@deepseek-ai/dsh-tool-bash' }] : []),
      ],
    }))
  }
}
