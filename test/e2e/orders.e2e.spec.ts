import { randomUUID } from 'node:crypto'
import { JwtService } from '@nestjs/jwt'
import { Test } from '@nestjs/testing'
import type { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { connectBroker } from '../../src/messaging/broker'
import { OrderPlacedPublisher } from '../../src/messaging/order-placed.publisher'
import { relayBatch } from '../../src/messaging/outbox-relay'
import { startConsumer } from '../../src/messaging/order-placed.consumer'
import { ORDER_PLACED_QUEUE, assertTopology } from '../../src/messaging/topology'
import { AppModule } from '../../src/app.module'
import { configureApp } from '../../src/http/configure-app'
import { Order } from '../../src/entities/order.entity'
import { Outbox } from '../../src/entities/outbox.entity'
import { startTestDatabase } from '../integration/testkit/database'
import { startTestBroker } from '../integration/testkit/broker'
import type { TestBroker } from '../integration/testkit/broker'
import type { TestDatabase } from '../integration/testkit/database'
import { insertProduct, insertUser } from '../integration/testkit/builders'
import { bearer } from '../integration/testkit/auth'

describe('orders (e2e)', () => {
    let database: TestDatabase
    let broker: TestBroker
    let app: INestApplication

    beforeAll(async () => {
        database = await startTestDatabase()
        broker = await startTestBroker()
        process.env.DATABASE_URL = database.container.getConnectionUri()
        process.env.BROKER_URL = broker.url

        const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()

        app = configureApp(moduleRef.createNestApplication())

        await app.init()
    })

    beforeEach(async () => {
        await database.truncate()
    })

    afterAll(async () => {
        await app?.close()
        await database?.stop()
        await broker?.stop()
    })

    it('should create an order and read it back', async () => {
        const buyer = await insertUser(database.dataSource)
        const kettle = await insertProduct(database.dataSource, { price: 149_900, stock: 10 })
        const laptop = await insertProduct(database.dataSource, { price: 3_999_900, stock: 10 })

        const authorization = await bearer(app, buyer)

        const created = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-create-order')
            .send({
                items: [
                    { product_id: kettle.id, quantity: 2 },
                    { product_id: laptop.id, quantity: 1 },
                ],
            })
            .expect(201)

        expect(created.body).toMatchObject({
            user_id: buyer.id,
            status: 'paid',
            total_cents: 2 * 149_900 + 3_999_900,
            items: [
                { product_id: kettle.id, quantity: 2, price_cents: 149_900 },
                { product_id: laptop.id, quantity: 1, price_cents: 3_999_900 },
            ],
        })

        const read = await request(app.getHttpServer())
            .get(`/orders/${created.body.id}`)
            .set('Authorization', authorization)
            .expect(200)

        expect(read.body).toEqual(created.body)

        const replay = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-create-order')
            .send({
                items: [
                    { product_id: kettle.id, quantity: 2 },
                    { product_id: laptop.id, quantity: 1 },
                ],
            })
            .expect(201)

        expect(replay.headers['idempotency-replay']).toBe('true')
        expect(replay.body.id).toBe(created.body.id)
    })

    it('should create one order for two concurrent requests with the same Idempotency-Key', async () => {
        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource)

        const authorization = await bearer(app, buyer)

        const send = () =>
            request(app.getHttpServer())
                .post('/orders')
                .set('Authorization', authorization)
                .set('Idempotency-Key', 'e2e-concurrent')
                .send({ items: [{ product_id: product.id, quantity: 1 }] })

        const [first, second] = await Promise.all([send(), send()])

        expect(first.status).toBe(201)
        expect(second.status).toBe(201)
        expect(second.body.id).toBe(first.body.id)
        expect(await database.dataSource.getRepository(Order).count()).toBe(1)
        expect(await database.dataSource.getRepository(Outbox).count()).toBe(1)
    })

    it('should return 422 when the Idempotency-Key is reused with a different body', async () => {
        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource)
        const authorization = await bearer(app, buyer)

        await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-reused-key')
            .send({ items: [{ product_id: product.id, quantity: 1 }] })
            .expect(201)

        const response = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-reused-key')
            .send({ items: [{ product_id: product.id, quantity: 2 }] })
            .expect(422)

        expect(response.headers['content-type']).toContain('application/problem+json')
    })

    it('should put order.placed into the outbox and let the relay publish it under the outbox id', async () => {
        const connection = await connectBroker(broker.url)
        const channel = await connection.createChannel()

        await assertTopology(channel)
        await channel.purgeQueue(ORDER_PLACED_QUEUE)

        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource)

        const created = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', await bearer(app, buyer))
            .set('Idempotency-Key', 'e2e-publish-order')
            .send({ items: [{ product_id: product.id, quantity: 1 }] })
            .expect(201)

        const [row] = await database.dataSource.getRepository(Outbox).find()

        expect(row).toMatchObject({ aggregateId: created.body.id, type: 'order.placed', publishedAt: null })
        expect((await channel.checkQueue(ORDER_PLACED_QUEUE)).messageCount).toBe(0)

        await relayBatch(database.dataSource, app.get(OrderPlacedPublisher))

        const message = await channel.get(ORDER_PLACED_QUEUE, { noAck: true })

        expect(message).not.toBe(false)
        expect((message || undefined)?.properties.messageId).toBe(row.id)
        expect(JSON.parse(String((message || undefined)?.content))).toMatchObject({
            eventId: `order.placed:${created.body.id}`,
            type: 'order.placed',
            data: { orderId: created.body.id, userId: buyer.id, total: created.body.total_cents },
        })

        await connection.close()
    })

    it('should pass the whole order contour from the request to the receipt issued by the consumer', async () => {
        const connection = await connectBroker(broker.url)
        const channel = await connection.createChannel()

        await assertTopology(channel)
        await channel.purgeQueue(ORDER_PLACED_QUEUE)
        await channel.close()

        const issued = new Promise<string>((resolve) => {
            void startConsumer({
                connection,
                dataSource: database.dataSource,
                onEffect: (event) => resolve(event.data.orderId),
            })
        })
        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource, { price: 149_900, stock: 3 })
        const authorization = await bearer(app, buyer)

        const created = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-contour')
            .send({ items: [{ product_id: product.id, quantity: 2 }] })
            .expect(201)

        await request(app.getHttpServer())
            .get(`/orders/${created.body.id}/receipt`)
            .set('Authorization', authorization)
            .expect(404)

        await relayBatch(database.dataSource, app.get(OrderPlacedPublisher))

        expect(await issued).toBe(created.body.id)

        const receipt = await request(app.getHttpServer())
            .get(`/orders/${created.body.id}/receipt`)
            .set('Authorization', authorization)
            .expect(200)

        expect(receipt.body).toMatchObject({
            order_id: created.body.id,
            event_id: `order.placed:${created.body.id}`,
            total_cents: 2 * 149_900,
        })

        const stranger = await insertUser(database.dataSource)

        await request(app.getHttpServer())
            .get(`/orders/${created.body.id}/receipt`)
            .set('Authorization', await bearer(app, stranger))
            .expect(403)

        const order = await request(app.getHttpServer())
            .get(`/orders/${created.body.id}`)
            .set('Authorization', authorization)
            .expect(200)

        expect(order.body).toMatchObject({ id: created.body.id, status: 'paid', total_cents: 2 * 149_900 })

        await connection.close()
    })

    it('should page orders with an opaque cursor and refuse a forged cursor with 400', async () => {
        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource, { stock: 10 })
        const authorization = await bearer(app, buyer)
        const created: string[] = []

        for (const key of ['page-1', 'page-2', 'page-3']) {
            const response = await request(app.getHttpServer())
                .post('/orders')
                .set('Authorization', authorization)
                .set('Idempotency-Key', key)
                .send({ items: [{ product_id: product.id, quantity: 1 }] })
                .expect(201)

            created.push(response.body.id)
        }

        const first = await request(app.getHttpServer()).get('/orders?limit=2').set('Authorization', authorization).expect(200)

        expect(first.body.items.map((order: { id: string }) => order.id)).toEqual([created[2], created[1]])
        expect(typeof first.body.next_cursor).toBe('string')

        const second = await request(app.getHttpServer())
            .get(`/orders?limit=2&cursor=${first.body.next_cursor}`)
            .set('Authorization', authorization)
            .expect(200)

        expect(second.body.items.map((order: { id: string }) => order.id)).toEqual([created[0]])
        expect(second.body.next_cursor).toBeNull()

        const forged = await request(app.getHttpServer())
            .get('/orders?cursor=not-a-cursor')
            .set('Authorization', authorization)
            .expect(400)

        expect(forged.headers['content-type']).toContain('application/problem+json')
    })

    it('should refuse an order without Idempotency-Key with 400 in problem+json', async () => {
        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource)

        const response = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', await bearer(app, buyer))
            .send({ items: [{ product_id: product.id, quantity: 1 }] })
            .expect(400)

        expect(response.headers['content-type']).toContain('application/problem+json')
        expect(response.body.detail).toContain('idempotency-key')
    })

    it('should return 404 in problem+json for an unknown order', async () => {
        const buyer = await insertUser(database.dataSource)

        const response = await request(app.getHttpServer())
            .get('/orders/999999')
            .set('Authorization', await bearer(app, buyer))
            .expect(404)

        expect(response.headers['content-type']).toContain('application/problem+json')
        expect(response.body).toMatchObject({ status: 404, instance: '/orders/999999' })
    })

    it('should return 400 when the body violates the OpenAPI contract', async () => {
        const buyer = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource)
        const authorization = await bearer(app, buyer)

        const empty = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-invalid-body')
            .send({ items: [] })
            .expect(400)

        expect(empty.headers['content-type']).toContain('application/problem+json')
        expect(empty.body.detail).toContain('items')

        const foreignBuyer = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', authorization)
            .set('Idempotency-Key', 'e2e-user-id-in-body')
            .send({ user_id: '1', items: [{ product_id: product.id, quantity: 1 }] })
            .expect(400)

        expect(foreignBuyer.body.detail).toContain('must NOT have additional properties')
    })

    it('should return 409 when the product is out of stock', async () => {
        const buyer = await insertUser(database.dataSource)
        const soldOut = await insertProduct(database.dataSource, { stock: 0 })

        await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', await bearer(app, buyer))
            .set('Idempotency-Key', 'e2e-out-of-stock')
            .send({ items: [{ product_id: soldOut.id, quantity: 1 }] })
            .expect(409)
    })

    it('should return 401 without a token and 403 for an order of another buyer', async () => {
        const owner = await insertUser(database.dataSource)
        const stranger = await insertUser(database.dataSource)
        const product = await insertProduct(database.dataSource)

        await request(app.getHttpServer())
            .post('/orders')
            .set('Idempotency-Key', 'e2e-anonymous')
            .send({ items: [{ product_id: product.id, quantity: 1 }] })
            .expect(401)

        const created = await request(app.getHttpServer())
            .post('/orders')
            .set('Authorization', await bearer(app, owner))
            .set('Idempotency-Key', 'e2e-owned')
            .send({ items: [{ product_id: product.id, quantity: 1 }] })
            .expect(201)

        await request(app.getHttpServer()).get(`/orders/${created.body.id}`).expect(401)

        const foreign = await request(app.getHttpServer())
            .get(`/orders/${created.body.id}`)
            .set('Authorization', await bearer(app, stranger))
            .expect(403)

        expect(foreign.headers['content-type']).toContain('application/problem+json')
    })

    it('should return 401 for a token whose kid is not among the verification keys', async () => {
        const buyer = await insertUser(database.dataSource)
        const token = await app
            .get(JwtService)
            .signAsync({ role: buyer.role, sid: randomUUID() }, { subject: buyer.id, jwtid: randomUUID(), keyid: 'retired-key' })

        await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`).expect(401)
        await request(app.getHttpServer()).get('/auth/me').set('Authorization', await bearer(app, buyer)).expect(200)
    })
})
