export const DISPATCH_QUEUE_NAME = 'tomato-dispatch'

export function getDispatchQueueName(simulationRunId: string | null): string {
  return simulationRunId
    ? `${DISPATCH_QUEUE_NAME}-simulation-${simulationRunId}`
    : DISPATCH_QUEUE_NAME
}
