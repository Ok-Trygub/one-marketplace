import { Injectable } from '@nestjs/common'
import { DataSource, QueryFailedError } from 'typeorm'
import { WalletTopUp } from '../entities/wallet-top-up.entity'
import { PaymentWebhookEvent } from '../entities/payment-webhook-event.entity'
import type { WebhookOutcome } from '../entities/payment-webhook-event.entity'
import { User } from '../entities/user.entity'
import { settleTopUp } from '../payments/top-up-settlement'
import { layerLogger } from '../observability/logger'

const log = layerLogger('wallet.service')

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type WalletFailure = 'TOP_UP_NOT_FOUND' | 'TOP_UP_FORBIDDEN' | 'IDEMPOTENCY_KEY_REUSED'

export class WalletError extends Error {
    readonly reason: WalletFailure

    constructor(reason: WalletFailure, message: string) {
        super(message)
        this.name = 'WalletError'
        this.reason = reason
    }
}

export type CreatedTopUp = {
    topUp: WalletTopUp
    replay: boolean
}

export type TopUpEvent = {
    eventId: string
    type: string
    topUpId: string
    amount: number
}

export type AppliedEvent = {
    outcome: WebhookOutcome
    duplicate: boolean
}

const isDuplicateEvent = (error: unknown): boolean => {
    if (!(error instanceof QueryFailedError)) {
        return false
    }

    const driverError = error.driverError as { code?: string; table?: string }

    return driverError.code === '23505' && driverError.table === 'payment_webhook_events'
}

@Injectable()
export class WalletService {
    constructor(private readonly dataSource: DataSource) {}

    async balance(userId: string): Promise<number> {
        const user = await this.dataSource.getRepository(User).findOneOrFail({
            where: { id: userId },
            select: { id: true, balance: true },
        })

        return user.balance
    }

    async createTopUp(userId: string, amount: number, idempotencyKey: string): Promise<CreatedTopUp> {
        const repository = this.dataSource.getRepository(WalletTopUp)
        const inserted = await repository
            .createQueryBuilder()
            .insert()
            .values({ userId, amount, idempotencyKey })
            .orIgnore()
            .returning('id')
            .execute()
        const createdId = (inserted.raw as { id: string }[])[0]?.id
        const topUp = await repository.findOneByOrFail(createdId ? { id: createdId } : { userId, idempotencyKey })

        if (!createdId && topUp.amount !== amount) {
            throw new WalletError(
                'IDEMPOTENCY_KEY_REUSED',
                `Idempotency-Key '${idempotencyKey}' was already used with a different request body`,
            )
        }

        log.info({ topUpId: topUp.id, amount, replay: !createdId }, 'top-up intent recorded')

        return { topUp, replay: !createdId }
    }

    async findTopUp(userId: string, topUpId: string): Promise<WalletTopUp> {
        const topUp = UUID_PATTERN.test(topUpId)
            ? await this.dataSource.getRepository(WalletTopUp).findOneBy({ id: topUpId })
            : null

        if (!topUp) {
            throw new WalletError('TOP_UP_NOT_FOUND', `Top-up '${topUpId}' was not found`)
        }

        if (topUp.userId !== userId) {
            throw new WalletError('TOP_UP_FORBIDDEN', `Top-up '${topUpId}' belongs to another user`)
        }

        return topUp
    }

    async applyEvent(event: TopUpEvent): Promise<AppliedEvent> {
        try {
            return await this.dataSource.transaction(async (manager) => {
                const topUp = UUID_PATTERN.test(event.topUpId)
                    ? await manager.getRepository(WalletTopUp).findOne({
                          where: { id: event.topUpId },
                          lock: { mode: 'pessimistic_write' },
                      })
                    : null
                const seen = await manager.getRepository(PaymentWebhookEvent).findOneBy({ eventId: event.eventId })

                if (seen) {
                    return { outcome: seen.outcome, duplicate: true }
                }

                const outcome = settleTopUp(topUp, event.amount)

                if (outcome === 'credited' && topUp) {
                    await manager.update(WalletTopUp, { id: topUp.id }, { status: 'succeeded', settledAt: () => 'now()' })
                    await manager.increment(User, { id: topUp.userId }, 'balance', topUp.amount)
                }

                await manager.insert(PaymentWebhookEvent, {
                    eventId: event.eventId,
                    type: event.type,
                    topUpId: event.topUpId,
                    amount: event.amount,
                    outcome,
                })

                log.info({ eventId: event.eventId, topUpId: event.topUpId, outcome }, 'payment webhook applied')

                return { outcome, duplicate: false }
            })
        } catch (error) {
            if (!isDuplicateEvent(error)) {
                throw error
            }

            const seen = await this.dataSource.getRepository(PaymentWebhookEvent).findOneByOrFail({ eventId: event.eventId })

            return { outcome: seen.outcome, duplicate: true }
        }
    }
}
