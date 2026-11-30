import { SIGNATURE_TOLERANCE_SECONDS, signPayload, verifySignature } from '../../src/payments/webhook-signature'
import { settleTopUp } from '../../src/payments/top-up-settlement'

const SECRET = 'unit-test-secret-of-at-least-32-characters'
const NOW = 1_800_000_000
const body = Buffer.from('{"id":"evt_1","type":"top_up.succeeded","data":{"top_up_id":"t","amount_cents":500}}')

describe('payment webhook signature', () => {
    it('should accept the signature made over the same raw bytes with the same secret', () => {
        expect(verifySignature(SECRET, signPayload(SECRET, NOW, body), body, NOW)).toBe('valid')
    })

    it('should reject a body that differs by one byte from the signed one', () => {
        const changed = Buffer.from(body.toString().replace('500', '501'))

        expect(verifySignature(SECRET, signPayload(SECRET, NOW, body), changed, NOW)).toBe('mismatch')
    })

    it('should reject a signature made with another secret', () => {
        expect(verifySignature(SECRET, signPayload(`${SECRET}-other`, NOW, body), body, NOW)).toBe('mismatch')
    })

    it('should reject a timestamp outside the tolerance window in both directions', () => {
        const old = NOW - SIGNATURE_TOLERANCE_SECONDS - 1
        const future = NOW + SIGNATURE_TOLERANCE_SECONDS + 1

        expect(verifySignature(SECRET, signPayload(SECRET, old, body), body, NOW)).toBe('stale')
        expect(verifySignature(SECRET, signPayload(SECRET, future, body), body, NOW)).toBe('stale')
    })

    it('should reject a timestamp moved after signing even inside the window', () => {
        const signature = signPayload(SECRET, NOW, body).replace(`t=${NOW}`, `t=${NOW - 1}`)

        expect(verifySignature(SECRET, signature, body, NOW)).toBe('mismatch')
    })

    it('should tell a missing header from a malformed one', () => {
        expect(verifySignature(SECRET, undefined, body, NOW)).toBe('missing')
        expect(verifySignature(SECRET, 't=abc,v1=00', body, NOW)).toBe('malformed')
        expect(verifySignature(SECRET, `v1=${'0'.repeat(64)}`, body, NOW)).toBe('malformed')
    })
})

describe('top-up settlement', () => {
    it('should credit a pending top-up when the reported amount equals the frozen one', () => {
        expect(settleTopUp({ amount: 500, status: 'pending' }, 500)).toBe('credited')
    })

    it('should refuse an amount that differs from the frozen one in either direction', () => {
        expect(settleTopUp({ amount: 500, status: 'pending' }, 499)).toBe('amount_mismatch')
        expect(settleTopUp({ amount: 500, status: 'pending' }, 501)).toBe('amount_mismatch')
    })

    it('should not credit a top-up that is already settled by another event', () => {
        expect(settleTopUp({ amount: 500, status: 'succeeded' }, 500)).toBe('already_settled')
    })

    it('should report an unknown top-up', () => {
        expect(settleTopUp(null, 500)).toBe('unknown_top_up')
    })
})
