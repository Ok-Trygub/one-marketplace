import { otelSdk } from './otel'
import 'reflect-metadata'
import { AppDataSource } from './data-source'
import { connectBroker } from './messaging/broker'
import { startConsumer, PREFETCH } from './messaging/order-placed.consumer'
import { layerLogger, logger } from './observability/logger'

const log = layerLogger('orders.consumer')

const main = async () => {
    await AppDataSource.initialize()

    const connection = await connectBroker()
    const consumer = await startConsumer({
        connection,
        dataSource: AppDataSource,
        ackDelayMs: Number(process.env.CONSUMER_ACK_DELAY_MS ?? 0),
        onEffect: (event) => log.info({ eventId: event.eventId, orderId: event.data.orderId }, 'receipt issued'),
    })

    log.info({ prefetch: PREFETCH }, 'consumer started')

    connection.on('close', () => {
        log.error('consumer lost the broker connection, exiting so the supervisor restarts it')
        process.exit(1)
    })

    const shutdown = async () => {
        connection.removeAllListeners('close')
        await consumer.stop()
        await connection.close()
        await AppDataSource.destroy()
        log.info({ ...consumer.stats }, 'consumer stopped')
        await otelSdk.shutdown()
        process.exit(0)
    }

    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
}

main().catch((error: unknown) => {
    logger.error({ err: error }, 'consumer failed')
    process.exit(1)
})
