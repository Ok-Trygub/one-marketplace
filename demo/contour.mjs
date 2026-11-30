import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5001'
const PASSWORD = process.env.SEED_PASSWORD ?? 'marketplace-dev'
const BUYER = process.env.CONTOUR_BUYER ?? 'olena.shevchenko@gmail.com'
const OTHER_BUYER = process.env.CONTOUR_OTHER_BUYER ?? 'andrii.bondarenko@ukr.net'
const RECEIPT_TIMEOUT_MS = Number(process.env.CONTOUR_RECEIPT_TIMEOUT_MS ?? 30000)
const CONTOUR_SERVICES = ['marketplace-api', 'marketplace-consumer', 'marketplace-relay']
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET
const TOP_UP_CENTS = 500_000

if (!WEBHOOK_SECRET) {
    throw new Error('PAYMENT_WEBHOOK_SECRET is required to play the payment provider: run through scripts/with-secrets.sh or export it')
}

const traceId = randomBytes(16).toString('hex')
const traceparent = () => `00-${traceId}-${randomBytes(8).toString('hex')}-01`

const call = async (method, path, { token, body, headers = {} } = {}) => {
    const response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
            traceparent: traceparent(),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await response.text()

    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null }
}

const login = async (email) => {
    const response = await call('POST', '/auth/login', { body: { email, password: PASSWORD } })

    if (response.status !== 200) {
        throw new Error(`login of ${email} returned ${response.status}`)
    }

    return response.body.access_token
}

const providerDelivers = async (body) => {
    const timestamp = Math.floor(Date.now() / 1000)
    const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.`).update(body).digest('hex')
    const response = await fetch(`${BASE_URL}/webhooks/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Payment-Signature': `t=${timestamp},v1=${signature}`, traceparent: traceparent() },
        body,
    })

    return response.status
}

const buyer = await login(BUYER)
const topUp = await call('POST', '/wallet/top-ups', {
    token: buyer,
    body: { amount_cents: TOP_UP_CENTS },
    headers: { 'Idempotency-Key': `contour-top-up-${randomUUID()}` },
})
const topUpBefore = await call('GET', `/wallet/top-ups/${topUp.body?.id}`, { token: buyer })
const webhookStatus = await providerDelivers(
    JSON.stringify({ id: `evt_${randomUUID()}`, type: 'top_up.succeeded', data: { top_up_id: topUp.body?.id, amount_cents: TOP_UP_CENTS } }),
)
const topUpAfter = await call('GET', `/wallet/top-ups/${topUp.body?.id}`, { token: buyer })
const otherBuyer = await login(OTHER_BUYER)
const products = await call('GET', '/products')
const product = products.body.items.find((item) => item.stock > 0)

if (!product) {
    throw new Error('no product with stock left, run npm run seed')
}

const order = { items: [{ product_id: product.id, quantity: 1 }] }
const idempotencyKey = `contour-${randomUUID()}`

const unauthorized = await call('POST', '/orders', { body: order, headers: { 'Idempotency-Key': idempotencyKey } })
const invalid = await call('POST', '/orders', {
    token: buyer,
    body: { items: [{ product_id: product.id, quantity: 0 }] },
    headers: { 'Idempotency-Key': `${idempotencyKey}-invalid` },
})
const created = await call('POST', '/orders', { token: buyer, body: order, headers: { 'Idempotency-Key': idempotencyKey } })
const replay = await call('POST', '/orders', { token: buyer, body: order, headers: { 'Idempotency-Key': idempotencyKey } })
const orderId = created.body?.id

const startedAt = Date.now()
let receipt = await call('GET', `/orders/${orderId}/receipt`, { token: buyer })
const receiptBeforeRelay = receipt.status

while (receipt.status === 404 && Date.now() - startedAt < RECEIPT_TIMEOUT_MS) {
    await sleep(250)
    receipt = await call('GET', `/orders/${orderId}/receipt`, { token: buyer })
}

const receiptSeconds = ((Date.now() - startedAt) / 1000).toFixed(2)
const final = await call('GET', `/orders/${orderId}`, { token: buyer })
const foreign = await call('GET', `/orders/${orderId}`, { token: otherBuyer })
const foreignReceipt = await call('GET', `/orders/${orderId}/receipt`, { token: otherBuyer })

const traceServices = async () => {
    if (!process.env.TRACE_API_URL) {
        return null
    }

    let services = []

    for (let attempt = 0; attempt < 30 && services.length < CONTOUR_SERVICES.length; attempt += 1) {
        const body = await fetch(`${process.env.TRACE_API_URL}/api/traces/${traceId}`)
            .then((response) => (response.ok ? response.json() : null))
            .catch(() => null)

        services = [...new Set(Object.values(body?.data?.[0]?.processes ?? {}).map((process) => process.serviceName))].sort()

        if (services.length < CONTOUR_SERVICES.length) {
            await sleep(1000)
        }
    }

    return services
}

const createdInPrometheus = async () => {
    if (!process.env.PROMETHEUS_URL) {
        return null
    }

    const query = encodeURIComponent('sum(http_requests_total{method="POST",route="/orders",status="201"})')

    for (let attempt = 0; attempt < 20; attempt += 1) {
        const body = await fetch(`${process.env.PROMETHEUS_URL}/api/v1/query?query=${query}`)
            .then((response) => (response.ok ? response.json() : null))
            .catch(() => null)
        const value = Number(body?.data?.result?.[0]?.value?.[1] ?? 0)

        if (value > 0) {
            return value
        }

        await sleep(1000)
    }

    return 0
}

const services = await traceServices()
const prometheusCreated = await createdInPrometheus()

const lines = {
    'contour-trace-id': traceId,
    'top-up-create-status': topUp.status,
    'top-up-status-before': topUpBefore.body?.status,
    'provider-webhook-status': webhookStatus,
    'top-up-status-after': topUpAfter.body?.status,
    'contour-order-id': orderId,
    'unauthorized-status': unauthorized.status,
    'invalid-body-status': invalid.status,
    'invalid-body-content-type': invalid.headers.get('content-type'),
    'create-status': created.status,
    'replay-status': replay.status,
    'replay-header': replay.headers.get('idempotency-replay'),
    'replay-same-order': replay.body?.id === orderId ? 1 : 0,
    'receipt-first-status': receiptBeforeRelay,
    'receipt-status': receipt.status,
    'receipt-seconds': receiptSeconds,
    'receipt-total-matches': receipt.body?.total_cents === created.body?.total_cents ? 1 : 0,
    'final-status': final.body?.status,
    'foreign-order-status': foreign.status,
    'foreign-receipt-status': foreignReceipt.status,
    'trace-services': services === null ? 'skipped, TRACE_API_URL is not set' : services.join(','),
    'prometheus-orders-created': prometheusCreated === null ? 'skipped, PROMETHEUS_URL is not set' : prometheusCreated,
}

for (const [key, value] of Object.entries(lines)) {
    console.log(`${key}=${value}`)
}

const holds =
    topUp.status === 201 &&
    topUpBefore.body?.status === 'pending' &&
    webhookStatus === 200 &&
    topUpAfter.body?.status === 'succeeded' &&
    unauthorized.status === 401 &&
    invalid.status === 400 &&
    created.status === 201 &&
    replay.status === 201 &&
    lines['replay-same-order'] === 1 &&
    receipt.status === 200 &&
    lines['receipt-total-matches'] === 1 &&
    final.body?.status === 'paid' &&
    foreign.status === 403 &&
    foreignReceipt.status === 403 &&
    (services === null || CONTOUR_SERVICES.every((service) => services.includes(service))) &&
    (prometheusCreated === null || prometheusCreated > 0)

console.log(`contour=${holds ? 'pass' : 'fail'}`)
process.exitCode = holds ? 0 : 1
