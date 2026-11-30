import { createPrivateKey, createPublicKey } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { z } from 'zod'

const isP256Key =
    (toKey: (pem: string) => KeyObject) =>
        (value: string): boolean => {
            try {
                const key = toKey(Buffer.from(value, 'base64').toString('utf8'))

                return key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
            } catch {
                return false
            }
        }

const emptyAsUndefined = (value: unknown): unknown => (value === '' ? undefined : value)

export const envSchema = z.object({
    PORT: z.coerce.number().int().min(1).max(65535),

    DB_URL: z
        .url({
            protocol: /^postgres$/,
        })
        .optional(),

    DB_PASSWORD_FILE: z.string().min(1).default('secrets/db_password'),

    BROKER_URL: z.url({
        protocol: /^amqps?$/,
    }),

    REDIS_URL: z.url({
        protocol: /^rediss?$/,
    }),

    REDIS_QUEUE_URL: z.url({
        protocol: /^rediss?$/,
    }),

    JWT_PRIVATE_KEY: z.string().refine(isP256Key(createPrivateKey), {
        message: 'must be a base64-encoded PEM private key on the P-256 curve',
    }),

    JWT_PUBLIC_KEY: z.string().refine(isP256Key(createPublicKey), {
        message: 'must be a base64-encoded PEM public key on the P-256 curve',
    }),

    JWT_KID: z.string().min(1),

    JWT_PREVIOUS_KID: z.preprocess(emptyAsUndefined, z.string().min(1).optional()),

    JWT_PREVIOUS_PUBLIC_KEY: z.preprocess(
        emptyAsUndefined,
        z
            .string()
            .refine(isP256Key(createPublicKey), {
                message: 'must be a base64-encoded PEM public key on the P-256 curve',
            })
            .optional(),
    ),

    REFRESH_TOKEN_PEPPER: z.string().min(32),

    STORAGE_ENDPOINT: z.preprocess(emptyAsUndefined, z.url({ protocol: /^https?$/ }).optional()),

    STORAGE_REGION: z.string().min(1).default('us-east-1'),

    STORAGE_ACCESS_KEY: z.string().min(1),

    STORAGE_SECRET_KEY: z.string().min(8),

    STORAGE_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, {
        message: 'must be a valid S3 bucket name: 3-63 lowercase letters, digits, dots or hyphens',
    }),

    PAYMENT_WEBHOOK_SECRET: z.string().min(32),

    LOG_LEVEL: z
        .enum(['debug', 'info', 'warn', 'error'])
        .default('info'),

    TIMEOUT_MS: z.coerce
        .number()
        .int()
        .positive()
        .default(5000),

    STARTUP_DELAY_MS: z.coerce.number().int().min(0).default(0),

    SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(0),
}).superRefine((env, context) => {
    if (Boolean(env.JWT_PREVIOUS_KID) !== Boolean(env.JWT_PREVIOUS_PUBLIC_KEY)) {
        context.addIssue({
            code: 'custom',
            path: [env.JWT_PREVIOUS_KID ? 'JWT_PREVIOUS_PUBLIC_KEY' : 'JWT_PREVIOUS_KID'],
            message: 'JWT_PREVIOUS_KID and JWT_PREVIOUS_PUBLIC_KEY are set together or not at all',
        })
    }

    if (env.JWT_PREVIOUS_KID && env.JWT_PREVIOUS_KID === env.JWT_KID) {
        context.addIssue({
            code: 'custom',
            path: ['JWT_PREVIOUS_KID'],
            message: 'must differ from JWT_KID',
        })
    }
})

export type Env = z.infer<typeof envSchema>

export function validate(raw: Record<string, unknown>): Env {
    const parsed = envSchema.safeParse(raw)

    if (!parsed.success) {
        throw new Error(
            `Invalid environment configuration:\n${parsed.error.issues
                .map(
                    (issue) =>
                        `${issue.path.join('.')}: ${issue.message}`,
                )
                .join('\n')}`,
        )
    }

    return parsed.data
}