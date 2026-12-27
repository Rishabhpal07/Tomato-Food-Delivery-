import type { RequestHandler } from 'express'
import type { LoginInput, RegisterInput } from '../auth/auth.schemas.js'
import { login, register, type AuthResponse } from '../auth/auth.service.js'

export const registerController: RequestHandler<
  Record<string, string>,
  AuthResponse,
  RegisterInput
> = async (req, res) => {
  const result = await register(req.body)
  res.status(201).json(result)
}

export const loginController: RequestHandler<
  Record<string, string>,
  AuthResponse,
  LoginInput
> = async (req, res) => {
  const result = await login(req.body)
  res.status(200).json(result)
}
