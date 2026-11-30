import { Injectable } from '@nestjs/common'
import { DataSource, LessThan } from 'typeorm'
import { Order } from '../entities/order.entity'
import { Receipt } from '../entities/receipt.entity'
import { checkout } from '../services/checkout.service'
import type { CheckoutInput } from '../services/checkout.service'
import { layerLogger } from '../observability/logger'

const log = layerLogger('orders.repo')

export type OrderStatusCount = {
    status: string
    count: string
}

@Injectable()
export class OrdersRepository {
    constructor(private readonly dataSource: DataSource) {}

    async create(input: CheckoutInput): Promise<Order> {
        const { orderId } = await checkout(this.dataSource, input)

        log.info({ orderId }, 'order inserted')
        const order = await this.findById(orderId)

        if (!order) {
            throw new Error(`order ${orderId} disappeared right after checkout`)
        }

        return order
    }

    findById(id: string): Promise<Order | null> {
        log.info({ orderId: id }, 'order lookup')

        return this.dataSource.getRepository(Order).findOne({
            where: { id },
            relations: { items: { product: true } },
            order: { items: { id: 'ASC' } },
        })
    }

    findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<Order | null> {
        return this.dataSource.getRepository(Order).findOne({
            where: { userId, idempotencyKey },
            relations: { items: { product: true } },
            order: { items: { id: 'ASC' } },
        })
    }

    async findOwnerId(id: string): Promise<string | null> {
        const order = await this.dataSource.getRepository(Order).findOne({
            where: { id },
            select: { id: true, userId: true },
        })

        return order?.userId ?? null
    }

    findReceipt(orderId: string): Promise<Receipt | null> {
        log.info({ orderId }, 'receipt lookup')

        return this.dataSource.getRepository(Receipt).findOneBy({ orderId })
    }

    listByUser(userId: string, limit?: number, beforeId?: string): Promise<Order[]> {
        return this.dataSource.getRepository(Order).find({
            where: beforeId ? { userId, id: LessThan(beforeId) } : { userId },
            relations: { items: true },
            order: { id: 'DESC', items: { id: 'ASC' } },
            take: limit,
        })
    }

    countByStatus(): Promise<OrderStatusCount[]> {
        return this.dataSource
            .getRepository(Order)
            .createQueryBuilder('o')
            .select('o.status', 'status')
            .addSelect('COUNT(*)', 'count')
            .groupBy('o.status')
            .orderBy('o.status', 'ASC')
            .getRawMany<OrderStatusCount>()
    }
}