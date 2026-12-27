import { Router } from 'express'
import { createEvalActorsController } from '../controllers/eval.controller.js'
import { validateBody } from '../middleware/validate-body.js'
import { evalActorsSchema } from '../eval/eval.schemas.js'

export const evalRouter = Router()

evalRouter.post('/actors', validateBody(evalActorsSchema), createEvalActorsController)
