import path from 'node:path'
import type { PostgresDataSourceOptions } from 'typeorm/driver/postgres/PostgresDataSourceOptions'
import { User } from '../entities/user.entity'
import { Product } from '../entities/product.entity'
import { Order } from '../entities/order.entity'
import { OrderItem } from '../entities/order-item.entity'
import { Job } from '../entities/job.entity'
import { Receipt } from '../entities/receipt.entity'
import { Outbox } from '../entities/outbox.entity'
import { ProcessedMessage } from '../entities/processed-message.entity'
import { RefreshToken } from '../entities/refresh-token.entity'
import { StoredFile } from '../entities/stored-file.entity'
import { IdempotencyKey } from '../entities/idempotency-key.entity'
import { WalletTopUp } from '../entities/wallet-top-up.entity'
import { PaymentWebhookEvent } from '../entities/payment-webhook-event.entity'

export type DatabaseConnection =
    | { url: string }
    | { host: string; port: number; username: string; password: string; database: string }

export const buildDataSourceOptions = (
    connection: DatabaseConnection,
): PostgresDataSourceOptions => ({
    type: 'postgres',
    ...connection,
    entities: [User, Product, Order, OrderItem, Job, Receipt, Outbox, ProcessedMessage, RefreshToken, StoredFile, IdempotencyKey, WalletTopUp, PaymentWebhookEvent],
    migrations: [path.join(__dirname, '..', 'migrations', '*.js')],
    synchronize: false,
    uuidExtension: 'pgcrypto',
})