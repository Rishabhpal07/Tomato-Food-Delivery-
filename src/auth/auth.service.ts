import bcrypt from 'bcrypt'
import jwt, { JsonWebTokenError, type JwtPayload } from 'jsonwebtoken'
import { Prisma, Role } from '../generated/prisma/client.js'
import { prisma } from '../config/db.js'
import { getConfig } from '../config/env.js'
import { HttpError } from '../lib/http-error.js'
import { z } from 'zod'
import type { LoginInput, RegisterInput } from './auth.schemas.js'

const TOKEN_ISSUER = 'tomato-api'
const TOKEN_AUDIENCE = 'tomato-api-client'
const ACCESS_TOKEN_TTL = '15m'
const accessTokenClaimsSchema = z.object({
  sub: z.string().regex(/^[1-9]\d*$/).transform(Number).refine(Number.isSafeInteger),
  role: z.enum(Role),
})

export type AuthContext = {
  userId: number
  role: Role
}

type SafeUser = {
  id: number
  email: string
  name: string | null
  role: Role
}

export type AuthResponse = {
  user: SafeUser
  accessToken: string
  tokenType: 'Bearer'
  expiresIn: number
}

export function issueAccessToken(user: SafeUser): AuthResponse {
  const accessToken = jwt.sign(
    { role: user.role },
    getConfig().jwtSecret,
    {
      algorithm: 'HS256',
      subject: String(user.id),
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
      expiresIn: ACCESS_TOKEN_TTL,
    },
  )

  return {
    user,
    accessToken,
    tokenType: 'Bearer',
    expiresIn: 900,
  }
}

export async function register(input: RegisterInput): Promise<AuthResponse> {
  const passwordHash = await bcrypt.hash(input.password, 12)

  try {
    const user = await prisma.user.create({
      data: {
        email: input.email,
        name: input.name,
        passwordHash,
        role: Role.CUSTOMER,
        customer: { create: {} },
      },
      select: { id: true, email: true, name: true, role: true },
    })

    return issueAccessToken(user)
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new HttpError(409, 'EMAIL_ALREADY_REGISTERED', 'An account with this email already exists')
    }

    throw error
  }
}

export async function login(input: LoginInput): Promise<AuthResponse> {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true, email: true, name: true, role: true, passwordHash: true },
  })

  if (!user?.passwordHash || !(await bcrypt.compare(input.password, user.passwordHash))) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect')
  }

  return issueAccessToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  })
}

export function verifyAccessToken(token: string): AuthContext {
  const secret = getConfig().jwtSecret

  let payload: string | JwtPayload
  try {
    payload = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
    })
  } catch (error) {
    if (error instanceof JsonWebTokenError) {
      throw new HttpError(401, 'INVALID_TOKEN', 'Access token is invalid or expired')
    }

    throw error
  }

  const claims = accessTokenClaimsSchema.safeParse(payload)
  if (!claims.success) {
    throw new HttpError(401, 'INVALID_TOKEN', 'Access token is invalid or expired')
  }

  return { userId: claims.data.sub, role: claims.data.role }
}
