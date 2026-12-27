import type { RequestHandler } from 'express'
import { getConfig } from '../config/env.js'
import { HttpError } from '../lib/http-error.js'
import { createEvaluationActors } from '../eval/eval.service.js'
import type { EvalActorsInput } from '../eval/eval.schemas.js'

export const createEvalActorsController: RequestHandler<
  Record<string, string>,
  unknown,
  EvalActorsInput
> = async (req, res) => {
  const simulationRunId = getConfig().simulationRunId
  const requestedRunId = req.header('X-Simulation-Run-ID')
  if (
    (simulationRunId !== null || requestedRunId !== undefined)
    && requestedRunId !== simulationRunId
  ) {
    throw new HttpError(409, 'SIMULATION_RUN_MISMATCH', 'Simulation run ID does not match this API process')
  }

  res.status(201).json(await createEvaluationActors(req.body))
}
