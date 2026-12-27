import { prisma } from '../config/db.js'
import { getConfig } from '../config/env.js'
import {
  applySimulationCleanup,
  getSimulationCleanupPlan,
} from '../simulation/cleanup.service.js'

function readRunId(): string {
  const option = process.argv.find((argument) => argument.startsWith('--run-id='))
  if (!option) {
    throw new Error('Provide --run-id=<simulation UUID>')
  }
  return option.slice('--run-id='.length)
}

async function main(): Promise<void> {
  const config = getConfig()
  const runId = readRunId()
  if (config.simulationRunId !== runId) {
    throw new Error('SIMULATION_RUN_ID must match --run-id')
  }

  const apply = process.argv.includes('--apply')
  if (apply && !process.argv.includes('--processes-stopped')) {
    throw new Error('Applying cleanup requires --processes-stopped after stopping the run API and worker')
  }

  const plan = apply
    ? await applySimulationCleanup(runId)
    : await getSimulationCleanupPlan(runId)
  console.log(JSON.stringify({
    mode: apply ? 'applied' : 'dry-run',
    externalReferencesClear: Object.values(plan.externalReferences).every((count) => count === 0),
    simulationRunId: plan.simulationRunId,
    records: plan.records,
    externalReferences: plan.externalReferences,
  }, null, 2))

  if (!apply) {
    console.log('Dry run only; pass --apply --processes-stopped to remove this run.')
  }
}

void main()
  .catch((error: unknown) => {
    console.error('Simulation cleanup failed', error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
