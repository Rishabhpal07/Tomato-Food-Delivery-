import { config as loadDotenv } from 'dotenv'
import { z } from 'zod'

loadDotenv({ path: ['.env.local', '.env'] })

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(86400).default(300),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().finite().positive().max(100).default(5),
  ETA_ESTIMATED_SPEED_KMH: z.coerce.number().finite().positive().max(150).default(25),
  SUPPORT_LLM_BASE_URL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().url().optional(),
  ),
  SUPPORT_LLM_MODEL: z.string().trim().min(1).default('qwen2.5:3b'),
  SUPPORT_LLM_API_KEY: z.string().default(''),
  ENABLE_EVAL_ENDPOINT: z.enum(['true', 'false']).default('false'),
  SIMULATION_RUN_ID: z.string().uuid().optional(),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
}).superRefine((data, context) => {
  if (data.SIMULATION_RUN_ID && new URL(data.REDIS_URL).pathname !== '/1') {
    context.addIssue({
      code: 'custom',
      path: ['REDIS_URL'],
      message: 'Simulation mode requires Redis database 1',
    })
  }
})

export type AppConfig = {
  databaseUrl: string
  jwtSecret: string
  paymentWebhookSecret: string
  paymentWebhookToleranceSeconds: number
  redisUrl: string
  dispatchSearchRadiusKm: number
  etaEstimatedSpeedKmh: number
  supportLlmBaseUrl: string | undefined
  supportLlmModel: string
  supportLlmApiKey: string
  enableEvalEndpoint: boolean
  simulationRunId: string | null
  nodeEnv: 'development' | 'test' | 'production'
  port: number
}

export function getConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env)

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'environment'}: ${issue.message}`)
      .join('; ')
    throw new Error(`Invalid environment configuration: ${issues}`)
  }

  return {
    databaseUrl: parsed.data.DATABASE_URL,
    jwtSecret: parsed.data.JWT_SECRET,
    paymentWebhookSecret: parsed.data.PAYMENT_WEBHOOK_SECRET,
    paymentWebhookToleranceSeconds: parsed.data.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
    redisUrl: parsed.data.REDIS_URL,
    dispatchSearchRadiusKm: parsed.data.DISPATCH_SEARCH_RADIUS_KM,
    etaEstimatedSpeedKmh: parsed.data.ETA_ESTIMATED_SPEED_KMH,
    supportLlmBaseUrl: parsed.data.SUPPORT_LLM_BASE_URL,
    supportLlmModel: parsed.data.SUPPORT_LLM_MODEL,
    supportLlmApiKey: parsed.data.SUPPORT_LLM_API_KEY,
    enableEvalEndpoint: parsed.data.ENABLE_EVAL_ENDPOINT === 'true',
    simulationRunId: parsed.data.SIMULATION_RUN_ID ?? null,
    nodeEnv: parsed.data.NODE_ENV,
    port: parsed.data.PORT,
  }
}
