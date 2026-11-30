import { createHash } from 'node:crypto'
import type { Env } from './env.schema'

export const FINGERPRINTED_SECRETS = ['JWT_PRIVATE_KEY', 'REFRESH_TOKEN_PEPPER', 'PAYMENT_WEBHOOK_SECRET', 'STORAGE_SECRET_KEY'] as const

export const fingerprint = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12)

export const configFingerprintLines = (env: Pick<Env, (typeof FINGERPRINTED_SECRETS)[number] | 'JWT_KID'>): string[] => [
    `[config] JWT_KID=${env.JWT_KID}`,
    ...FINGERPRINTED_SECRETS.map((name) => `[config] ${name} fp=${fingerprint(env[name])}`),
]
