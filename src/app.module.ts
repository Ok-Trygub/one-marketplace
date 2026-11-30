import { Module } from '@nestjs/common'
import { AppConfigModule } from './config/config.module'
import { DatabaseModule } from './database/database.module'
import { MessagingModule } from './messaging/messaging.module'
import { RedisModule } from './redis/redis.module'
import { ProductCardsQueueModule } from './queue/product-cards-queue.module'
import { AuthModule } from './auth/auth.module'
import { StorageModule } from './storage/storage.module'
import { ProductCardRefresher } from './queue/product-card-refresher'
import { HealthController } from './controllers/health.controller'
import { ProductsController } from './controllers/products.controller'
import { OrdersController } from './controllers/orders.controller'
import { SessionsController } from './controllers/sessions.controller'
import { ProductsRepository } from './repositories/products.repository'
import { OrdersRepository } from './repositories/orders.repository'
import { UsersRepository } from './repositories/users.repository'
import { OrderEventsService } from './services/order-events.service'
import { OrderStatusService } from './services/order-status.service'
import { PlaceOrderService } from './services/place-order.service'
import { ProductCardService } from './services/product-card.service'
import { SessionService } from './services/session.service'
import { RateLimiterService } from './services/rate-limiter.service'
import { OrdersGateway } from './gateways/orders.gateway'
import { AuthController } from './controllers/auth.controller'
import { UploadsController } from './controllers/uploads.controller'
import { FilesController } from './controllers/files.controller'
import { ProbesController } from './controllers/probes.controller'
import { Readiness } from './http/readiness'
import { UploadsService } from './services/uploads.service'
import { IdempotencyService } from './services/idempotency.service'
import { WalletService } from './services/wallet.service'
import { WalletController } from './controllers/wallet.controller'
import { PaymentWebhooksController } from './controllers/payment-webhooks.controller'
import { WebhookSignatureGuard } from './payments/webhook-signature.guard'

@Module({
    imports: [AppConfigModule, DatabaseModule, MessagingModule, RedisModule, ProductCardsQueueModule, AuthModule, StorageModule],
    controllers: [AuthController, HealthController, ProductsController, OrdersController, SessionsController, UploadsController, FilesController, ProbesController, WalletController, PaymentWebhooksController],
    providers: [
        ProductsRepository,
        OrdersRepository,
        UsersRepository,
        OrderEventsService,
        OrderStatusService,
        PlaceOrderService,
        ProductCardService,
        SessionService,
        RateLimiterService,
        ProductCardRefresher,
        OrdersGateway,
        UploadsService,
        IdempotencyService,
        WalletService,
        WebhookSignatureGuard,
        Readiness,
    ],
})
export class AppModule {}