import { createHmac, timingSafeEqual } from 'node:crypto'

export const SIGNATURE_HEADER = 'payment-signature'

export const SIGNATURE_TOLERANCE_SECONDS = 300

export type SignatureCheck = 'valid' | 'missing' | 'malformed' | 'stale' | 'mismatch'

const digest = (secret: string, timestamp: number, rawBody: Buffer): string => {
    return createHmac('sha256', secret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest('hex')
}

export const signPayload = (secret: string, timestamp: number, rawBody: Buffer): string => {
    return `t=${timestamp},v1=${digest(secret, timestamp, rawBody)}`
}

const parseHeader = (header: string): { timestamp: number; signature: string } | null => {
    const fields = new Map(
        header.split(',').map((part) => {
            const [name, ...rest] = part.trim().split('=')

            return [name, rest.join('=')] as const
        }),
    )
    const timestamp = fields.get('t')
    const signature = fields.get('v1')

    if (!timestamp || !/^\d+$/.test(timestamp) || !signature || !/^[0-9a-f]{64}$/.test(signature)) {
        return null
    }

    return { timestamp: Number(timestamp), signature }
}

export const verifySignature = (
    secret: string,
    header: string | undefined,
    rawBody: Buffer | undefined,
    nowSeconds: number,
): SignatureCheck => {
    if (!header || !rawBody) {
        return 'missing'
    }

    const parsed = parseHeader(header)

    if (!parsed) {
        return 'malformed'
    }

    if (Math.abs(nowSeconds - parsed.timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
        return 'stale'
    }

    const expected = Buffer.from(digest(secret, parsed.timestamp, rawBody), 'hex')
    const received = Buffer.from(parsed.signature, 'hex')

    return timingSafeEqual(expected, received) ? 'valid' : 'mismatch'
}
