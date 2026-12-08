import { writeSync } from 'node:fs';

type BootstrapStage =
  | 'dependency.database'
  | 'dependency.redis'
  | 'dependency.queue'
  | 'dependency.storage'
  | 'dependency.email'
  | 'conversion.infrastructure-ready'
  | 'conversion.engine'
  | 'conversion.engine.platform'
  | 'conversion.engine.cgroup-read'
  | 'conversion.engine.pid-budget'
  | 'conversion.engine.memory-budget'
  | 'conversion.engine.cpu-budget'
  | 'conversion.engine.spawn'
  | 'conversion.engine.resource-limits'
  | 'conversion.engine.node-exec'
  | 'conversion.engine.node-start'
  | 'conversion.engine.sharp-import'
  | 'conversion.engine.timeout'
  | 'conversion.engine.output-limit'
  | 'conversion.engine.child-exit'
  | 'conversion.engine.ready-output'
  | 'conversion.redis'
  | 'conversion.queue-ready'
  | 'notification.infrastructure-ready'
  | 'notification.redis'
  | 'notification.queue-ready'
  | 'worker.health-file';

export function logBootstrapStage(stage: BootstrapStage, passed: boolean) {
  try {
    // Flush before the entrypoint's process.exit(1); never include exception data.
    writeSync(2, `[WorkerBootstrap] stage=${stage} status=${passed ? 'PASS' : 'FAIL'}\n`);
  } catch {
    // A diagnostic write must not change startup or mask its original failure.
  }
}

export async function bootstrapStage<T>(
  stage: BootstrapStage,
  check: () => Promise<T>,
): Promise<T> {
  try {
    const result = await check();
    logBootstrapStage(stage, true);
    return result;
  } catch (error) {
    logBootstrapStage(stage, false);
    throw error;
  }
}
