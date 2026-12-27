import { PrismaNeon } from '@prisma/adapter-neon'
import { PrismaClient } from '../generated/prisma/client'
import { getConfig } from './env.js'

const adapter = new PrismaNeon({
  connectionString: getConfig().databaseUrl,
})

export const prisma = new PrismaClient({ adapter })