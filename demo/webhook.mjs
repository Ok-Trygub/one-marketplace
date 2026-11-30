import { createHmac, randomUUID } from 'node:crypto'

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5001'
const PASSWORD = process.env.SEED_PASSWORD ?? 'marketplace-dev'
const USER = process.env.WEBHOOK_USER ?? 'iryna.kovalenko@gmail.com'
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET

if (!SECRET) {
    throw new Error('PAYMENT_WEBHOOK_SECRET is required: run through scripts/with-secrets.sh or export it')
}

const sign = (rawBody, timestamp = Math.floor(Date.now() / 1000), secret = SECRET) => {
    const digest = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')

    return `t=${timestamp},v1=${digest}`
}

const call = async (method, path, { token, rawBody, headers = {} } = {}) => {
    const response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
        },
        body: rawBody,
    })
    const text = await response.text()

    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null }
}

const deliver = (rawBody, signature) => call('POST', '/webhooks/payments', { rawBody, headers: { 'Payment-Signature': signature } })

const login = await call('POST', '/auth/login', { rawBody: JSON.stringify({ email: USER, password: PASSWORD }) })
const token = login.body.access_token
const balance = async () => (await call('GET', '/wallet', { token })).body.balance_cents

const createTopUp = async (amount) => {
    const response = await call('POST', '/wallet/top-ups', {
        token,
        rawBody: JSON.stringify({ amount_cents: amount }),
        headers: { 'Idempotency-Key': `webhook-demo-${randomUUID()}` },
    })

    return response.body.id
}

const event = (topUpId, amount) =>
    JSON.stringify({ id: `evt_${randomUUID()}`, type: 'top_up.succeeded', data: { top_up_id: topUpId, amount_cents: amount } })

const AMOUNT = 12_345
const before = await balance()
const topUpId = await createTopUp(AMOUNT)
const body = event(topUpId, AMOUNT)
const signature = sign(body)

const tampered = await deliver(body.replace(String(AMOUNT), String(AMOUNT * 100)), signature)
const foreignSecret = await deliver(body, sign(body, undefined, `${SECRET}-not-ours`))
const stale = await deliver(body, sign(body, Math.floor(Date.now() / 1000) - 3600))
const first = await deliver(body, signature)
const repeats = await Promise.all(Array.from({ length: 5 }, () => deliver(body, signature)))
const afterCredit = await balance()
const secondPaymentBody = event(topUpId, AMOUNT)
const secondPayment = await deliver(secondPaymentBody, sign(secondPaymentBody))
const afterSecondPayment = await balance()

const mismatchTopUp = await createTopUp(AMOUNT)
const mismatchBody = event(mismatchTopUp, AMOUNT + 1)
const mismatch = await deliver(mismatchBody, sign(mismatchBody))
const afterMismatch = await balance()
const settled = await call('GET', `/wallet/top-ups/${topUpId}`, { token })
const unsettled = await call('GET', `/wallet/top-ups/${mismatchTopUp}`, { token })

const lines = {
    accepted: [first, ...repeats, secondPayment].filter((response) => response.body?.outcome === 'credited' && response.body?.duplicate === false).length,
    'rejected-signature': [tampered, foreignSecret, stale].filter((response) => response.status === 401).length,
    'amount-mismatch': mismatch.status === 422 ? 1 : 0,
    duplicates: repeats.filter((response) => response.body?.duplicate === true).length > 0 ? 1 : 0,
    'tampered-body-status': tampered.status,
    'foreign-secret-status': foreignSecret.status,
    'stale-timestamp-status': stale.status,
    'first-delivery-status': first.status,
    'first-delivery-outcome': first.body?.outcome,
    'repeat-deliveries': repeats.length,
    'repeat-duplicates': repeats.filter((response) => response.body?.duplicate === true).length,
    'balance-delta': afterCredit - before,
    'second-event-same-top-up-outcome': secondPayment.body?.outcome,
    'balance-delta-after-second-event': afterSecondPayment - afterCredit,
    'frozen-amount': AMOUNT,
    'amount-mismatch-status': mismatch.status,
    'balance-delta-after-mismatch': afterMismatch - afterSecondPayment,
    'settled-top-up-status': settled.body?.status,
    'mismatched-top-up-status': unsettled.body?.status,
}

for (const [key, value] of Object.entries(lines)) {
    console.log(`${key}=${value}`)
}

const holds =
    lines.accepted === 1 &&
    lines['rejected-signature'] === 3 &&
    secondPayment.status === 200 &&
    secondPayment.body?.outcome === 'already_settled' &&
    lines['balance-delta-after-second-event'] === 0 &&
    tampered.status === 401 &&
    foreignSecret.status === 401 &&
    stale.status === 401 &&
    first.status === 200 &&
    first.body?.outcome === 'credited' &&
    lines['repeat-duplicates'] === repeats.length &&
    lines['balance-delta'] === AMOUNT &&
    mismatch.status === 422 &&
    lines['balance-delta-after-mismatch'] === 0 &&
    settled.body?.status === 'succeeded' &&
    unsettled.body?.status === 'pending'

console.log(`webhook=${holds ? 'pass' : 'fail'}`)
process.exitCode = holds ? 0 : 1
