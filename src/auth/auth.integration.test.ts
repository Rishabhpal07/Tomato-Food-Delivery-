import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Role } from '../generated/prisma/client.js'
import { createApp } from '../app.js'

const testState = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://localhost/tomato-test'
  process.env.JWT_SECRET = 'auth-test-secret-with-at-least-32-characters'
  process.env.PAYMENT_WEBHOOK_SECRET = 'auth-test-webhook-secret'

  return {
    createUser: vi.fn(),
    findUser: vi.fn(),
  }
})

vi.mock('../config/db.js', () => ({
  prisma: {
    user: {
      create: testState.createUser,
      findUnique: testState.findUser,
    },
  },
}))

const app = createApp()
const jwtSecret = 'auth-test-secret-with-at-least-32-characters'

beforeEach(() => {
  testState.createUser.mockReset()
  testState.findUser.mockReset()
})

describe('authentication endpoints', () => {
  it('registers a customer with a password hash and returns a valid JWT', async () => {
    testState.createUser.mockImplementation(async ({ data, select }) => ({
      id: 42,
      email: data.email,
      name: data.name,
      role: Role.CUSTOMER,
    }))

    const response = await request(app).post('/api/auth/register').send({
      name: 'Tomato Customer',
      email: 'CUSTOMER@example.com',
      password: 'safe-password-123',
    })

    expect(response.status).toBe(201)
    expect(response.body.user).toEqual({
      id: 42,
      email: 'customer@example.com',
      name: 'Tomato Customer',
      role: Role.CUSTOMER,
    })
    expect(response.body).not.toHaveProperty('user.passwordHash')
    expect(jwt.verify(response.body.accessToken, jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'tomato-api',
      audience: 'tomato-api-client',
    })).toMatchObject({ sub: '42', role: Role.CUSTOMER })
    expect(testState.createUser).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        passwordHash: expect.any(String),
        customer: { create: {} },
      }),
    }))
  })

  it('rejects a numeric password instead of coercing it to a string', async () => {
    const response = await request(app).post('/api/auth/register').send({
      email: 'numeric@example.com',
      password: 1234,
    })

    expect(response.status).toBe(400)
    expect(testState.createUser).not.toHaveBeenCalled()
  })

  it('logs in with a stored password hash and issues a customer token', async () => {
    const passwordHash = await bcrypt.hash('safe-password-123', 4)
    testState.findUser.mockResolvedValue({
      id: 77,
      email: 'customer@example.com',
      name: 'Tomato Customer',
      role: Role.CUSTOMER,
      passwordHash,
    })

    const response = await request(app).post('/api/auth/login').send({
      email: 'customer@example.com',
      password: 'safe-password-123',
    })

    expect(response.status).toBe(200)
    expect(jwt.verify(response.body.accessToken, jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'tomato-api',
      audience: 'tomato-api-client',
    })).toMatchObject({ sub: '77', role: Role.CUSTOMER })
  })
})
