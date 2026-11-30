import { Injectable, UnprocessableEntityException } from '@nestjs/common'
import { createHash } from 'node:crypto'
import { DataSource, QueryFailedError } from 'typeorm'
import type { EntityManager } from 'typeorm'
import { IdempotencyKey } from '../entities/idempotency-key.entity'

export type IdempotencyResult<T> = {
    response: T
    statusCode: number
    replay: boolean
}

const canonicalize = (value: unknown): string => {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalize).join(',')}]`
    }

    if (value !== null && typeof value === 'object') {
        const object = value as Record<string, unknown>

        return `{${Object.keys(object)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalize(object[key])}`)
            .join(',')}}`
    }

    return JSON.stringify(value)
}

export const createFingerprint = (value: unknown): string => {
    return createHash('sha256').update(canonicalize(value)).digest('hex')
}

const isKeyTaken = (error: unknown): boolean => {
    if (!(error instanceof QueryFailedError)) {
        return false
    }

    const driverError = error.driverError as { code?: string; table?: string }

    return driverError.code === '23505' && driverError.table === 'idempotency_keys'
}

@Injectable()
export class IdempotencyService {
    constructor(private readonly dataSource: DataSource) {}

    async run<T extends object>(
        scope: string,
        key: string,
        requestBody: unknown,
        create: (manager: EntityManager) => Promise<T>,
        statusCode = 201,
    ): Promise<IdempotencyResult<T>> {
        const fingerprint = createFingerprint(requestBody)
        const existing = await this.find<T>(scope, key, fingerprint)

        if (existing) {
            return existing
        }

        try {
            return await this.dataSource.transaction(async (manager) => {
                const response = await create(manager)

                await manager.insert(IdempotencyKey, { scope, key, fingerprint, statusCode, response })

                return { response, statusCode, replay: false }
            })
        } catch (error) {
            if (!isKeyTaken(error)) {
                throw error
            }

            const winner = await this.find<T>(scope, key, fingerprint)

            if (!winner) {
                throw error
            }

            return winner
        }
    }

    private async find<T extends object>(scope: string, key: string, fingerprint: string): Promise<IdempotencyResult<T> | null> {
        const record = await this.dataSource.getRepository(IdempotencyKey).findOneBy({ scope, key })

        if (!record) {
            return null
        }

        if (record.fingerprint !== fingerprint) {
            throw new UnprocessableEntityException('Idempotency-Key was already used with a different request body')
        }

        return { response: record.response as T, statusCode: record.statusCode, replay: true }
    }
}
