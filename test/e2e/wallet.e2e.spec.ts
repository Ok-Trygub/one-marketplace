import { randomUUID } from 'node:crypto'
import { Test } from '@nestjs/testing'
import type { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { AppModule } from '../../src/app.module'
import { configureApp } from '../../src/http/configure-app'
import { User } from '../../src/entities/user.entity'
import { PaymentWebhookEvent } from '../../src/entities/payment-webhook-event.entity'
import { signPayload } from '../../src/payments/webhook-signature'
import { startTestDatabase } from '../integration/testkit/database'
import { startTestBroker } from '../integration/testkit/broker'
import type { TestBroker } from '../integration/testkit/broker'
import type { TestDatabase } from '../integration/testkit/database'
import { insertUser } from '../integration/testkit/builders'
import { bearer } from '../integration/testkit/auth'

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

describe('wallet top-ups and the payment webhook (e2e)', () => {
    let database: TestDatabase
    let broker: TestBroker
    let app: INestApplication

    const secret = (): string => process.env.PAYMENT_WEBHOOK_SECRET as string

    const deliver = (rawBody: string, signature: string) =>
        request(app.getHttpServer())
            .post('/webhooks/payments')
            .set('Content-Type', 'application/json')
            .set('Payment-Signature', signature)
            .send(rawBody)

    const event = (topUpId: string, amount: number, id = `evt_${randomUUID()}`): string =>
        JSON.stringify({ id, type: 'top_up.succeeded', data: { top_up_id: topUpId, amount_cents: amount } })

    const balanceOf = async (userId: string): Promise<number> =>
        (await database.dataSource.getRepository(User).findOneByOrFail({ id: userId })).balance

    const createTopUp = async (authorization: string, amount: number): Promise<string> => {
        const response = await request(app.getHttpServer())
            .post('/wallet/top-ups')
            .set('Authorization', authorization)
            .set('Idempotency-Key', `top-up-${randomUUID()}`)
            .send({ amount_cents: amount })
            .expect(201)

        return response.body.id as string
    }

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

    it('should credit the frozen amount once and treat a repeated event id as a duplicate', async () => {
        const user = await insertUser(database.dataSource, { balance: 0 })
        const authorization = await bearer(app, user)
        const topUpId = await createTopUp(authorization, 50_000)
        const body = event(topUpId, 50_000)
        const signature = signPayload(secret(), nowSeconds(), Buffer.from(body))

        const first = await deliver(body, signature).expect(200)

        expect(first.body).toEqual({ event_id: JSON.parse(body).id, outcome: 'credited', duplicate: false })

        const second = await deliver(body, signature).expect(200)

        expect(second.headers['webhook-duplicate']).toBe('true')
        expect(second.body).toMatchObject({ outcome: 'credited', duplicate: true })
        expect(await balanceOf(user.id)).toBe(50_000)

        const topUp = await request(app.getHttpServer())
            .get(`/wallet/top-ups/${topUpId}`)
            .set('Authorization', authorization)
            .expect(200)

        expect(topUp.body).toMatchObject({ id: topUpId, amount_cents: 50_000, status: 'succeeded' })
        expect(topUp.body.settled_at).not.toBeNull()

        const wallet = await request(app.getHttpServer()).get('/wallet').set('Authorization', authorization).expect(200)

        expect(wallet.body).toEqual({ balance_cents: 50_000 })
    })

    it('should credit a top-up once even when the provider pays it again under a new event id', async () => {
        const user = await insertUser(database.dataSource, { balance: 0 })
        const topUpId = await createTopUp(await bearer(app, user), 9_000)
        const firstPayment = event(topUpId, 9_000)
        const secondPayment = event(topUpId, 9_000)

        await deliver(firstPayment, signPayload(secret(), nowSeconds(), Buffer.from(firstPayment))).expect(200)

        const again = await deliver(secondPayment, signPayload(secret(), nowSeconds(), Buffer.from(secondPayment))).expect(200)

        expect(again.body).toMatchObject({ outcome: 'already_settled', duplicate: false })
        expect(await balanceOf(user.id)).toBe(9_000)
    })

    it('should credit once when the same event arrives ten times concurrently', async () => {
        const user = await insertUser(database.dataSource, { balance: 0 })
        const topUpId = await createTopUp(await bearer(app, user), 7_000)
        const body = event(topUpId, 7_000)
        const signature = signPayload(secret(), nowSeconds(), Buffer.from(body))

        const responses = await Promise.all(Array.from({ length: 10 }, () => deliver(body, signature)))

        expect(responses.map((response) => response.status)).toEqual(Array(10).fill(200))
        expect(responses.filter((response) => response.body.duplicate === false)).toHaveLength(1)
        expect(await balanceOf(user.id)).toBe(7_000)
        expect(await database.dataSource.getRepository(PaymentWebhookEvent).count()).toBe(1)
    })

    it('should reject a body changed after signing, a foreign secret and a stale timestamp with 401', async () => {
        const user = await insertUser(database.dataSource, { balance: 0 })
        const topUpId = await createTopUp(await bearer(app, user), 10_000)
        const body = event(topUpId, 10_000)
        const tampered = body.replace('10000', '99999')

        const changed = await deliver(tampered, signPayload(secret(), nowSeconds(), Buffer.from(body))).expect(401)

        expect(changed.headers['content-type']).toContain('application/problem+json')

        await deliver(body, signPayload('another-secret-of-the-same-length-000000', nowSeconds(), Buffer.from(body))).expect(401)
        await deliver(body, signPayload(secret(), nowSeconds() - 3600, Buffer.from(body))).expect(401)
        await deliver(body, 'v1=deadbeef').expect(401)

        expect(await balanceOf(user.id)).toBe(0)
        expect(await database.dataSource.getRepository(PaymentWebhookEvent).count()).toBe(0)
    })

    it('should signature-check the raw bytes, so the same JSON with other whitespace is rejected', async () => {
        const user = await insertUser(database.dataSource, { balance: 0 })
        const topUpId = await createTopUp(await bearer(app, user), 3_000)
        const compact = event(topUpId, 3_000)
        const spaced = JSON.stringify(JSON.parse(compact), null, 2)

        await deliver(spaced, signPayload(secret(), nowSeconds(), Buffer.from(compact))).expect(401)
        await deliver(spaced, signPayload(secret(), nowSeconds(), Buffer.from(spaced))).expect(200)
    })

    it('should refuse an amount different from the frozen one with 422 and keep the balance', async () => {
        const user = await insertUser(database.dataSource, { balance: 0 })
        const authorization = await bearer(app, user)
        const topUpId = await createTopUp(authorization, 20_000)
        const body = event(topUpId, 20_001)

        const response = await deliver(body, signPayload(secret(), nowSeconds(), Buffer.from(body))).expect(422)

        expect(response.headers['content-type']).toContain('application/problem+json')
        expect(await balanceOf(user.id)).toBe(0)

        const topUp = await request(app.getHttpServer())
            .get(`/wallet/top-ups/${topUpId}`)
            .set('Authorization', authorization)
            .expect(200)

        expect(topUp.body).toMatchObject({ status: 'pending', settled_at: null })
    })

    it('should return 404 for an event about an unknown top-up and 403 for a top-up of another user', async () => {
        const owner = await insertUser(database.dataSource)
        const stranger = await insertUser(database.dataSource)
        const topUpId = await createTopUp(await bearer(app, owner), 1_000)
        const body = event(randomUUID(), 1_000)

        await deliver(body, signPayload(secret(), nowSeconds(), Buffer.from(body))).expect(404)
        await request(app.getHttpServer())
            .get(`/wallet/top-ups/${topUpId}`)
            .set('Authorization', await bearer(app, stranger))
            .expect(403)
        await request(app.getHttpServer()).post('/wallet/top-ups').send({ amount_cents: 1 }).expect(401)
    })

    it('should replay a top-up for the same Idempotency-Key and refuse it with another amount', async () => {
        const user = await insertUser(database.dataSource)
        const authorization = await bearer(app, user)
        const create = (amount: number) =>
            request(app.getHttpServer())
                .post('/wallet/top-ups')
                .set('Authorization', authorization)
                .set('Idempotency-Key', 'same-top-up')
                .send({ amount_cents: amount })

        const first = await create(4_000).expect(201)
        const replay = await create(4_000).expect(201)

        expect(replay.headers['idempotency-replay']).toBe('true')
        expect(replay.body.id).toBe(first.body.id)

        await create(4_001).expect(422)
        await create(0).expect(400)
    })
})
