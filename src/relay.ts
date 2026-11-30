import { otelSdk } from './otel'
import 'reflect-metadata'
import { setTimeout as sleep } from 'node:timers/promises'
import { AppDataSource } from './data-source'
import { connectBroker } from './messaging/broker'
import { OrderPlacedPublisher } from './messaging/order-placed.publisher'
import { relayBatch } from './messaging/outbox-relay'
import { cleanupOutbox } from './messaging/outbox-cleanup'
import { layerLogger, logger } from './observability/logger'

const log = layerLogger('outbox.relay')

const POLL_INTERVAL_MS = 1000
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000

const main = async () => {
    await AppDataSource.initialize()

    const connection = await connectBroker()
    const publisher = new OrderPlacedPublisher(connection)

    await publisher.open()

    let running = true
    let nextCleanupAt = 0

    const stop = () => {
        running = false
    }

    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)

    log.info({ pollMs: POLL_INTERVAL_MS, cleanupMs: CLEANUP_INTERVAL_MS }, 'relay started')

    connection.on('close', () => {
        log.error('relay lost the broker connection, exiting so the supervisor restarts it')
        process.exit(1)
    })

    while (running) {
        try {
            if (Date.now() >= nextCleanupAt) {
                const deleted = await cleanupOutbox(AppDataSource)

                if (deleted > 0) {
                    log.info({ deleted }, 'relay cleaned the outbox')
                }

                nextCleanupAt = Date.now() + CLEANUP_INTERVAL_MS
            }

            const published = await relayBatch(AppDataSource, publisher)

            if (published > 0) {
                log.info({ published }, 'relay batch published')
                continue
            }
        } catch (error: unknown) {
            const { message, code } = error instanceof Error ? (error as Error & { code?: unknown }) : { message: String(error), code: undefined }

            log.error({ err: { message, code } }, 'relay pass failed, the unpublished rows stay in the outbox for the next pass')
        }

        await sleep(POLL_INTERVAL_MS)
    }

    connection.removeAllListeners('close')
    await connection.close()
    await AppDataSource.destroy()
    log.info('relay stopped')
    await otelSdk.shutdown()
}

main().catch((error: unknown) => {
    logger.error({ err: error }, 'relay failed')
    process.exit(1)
})
