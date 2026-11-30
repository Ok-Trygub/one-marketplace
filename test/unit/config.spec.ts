import { configFingerprintLines, fingerprint } from '../../src/config/fingerprint'

describe('config fingerprints', () => {
    it('should print a stable short fingerprint that changes with the value and never the value itself', () => {
        const env = {
            JWT_KID: 'k1',
            JWT_PRIVATE_KEY: 'private-key-value',
            REFRESH_TOKEN_PEPPER: 'pepper-value',
            PAYMENT_WEBHOOK_SECRET: 'webhook-secret-value',
            STORAGE_SECRET_KEY: 'storage-secret-value',
        }
        const before = configFingerprintLines(env)
        const rotated = configFingerprintLines({ ...env, PAYMENT_WEBHOOK_SECRET: 'rotated-webhook-secret-value' })

        expect(before).toEqual(configFingerprintLines(env))
        expect(before.find((line) => line.startsWith('[config] PAYMENT_WEBHOOK_SECRET fp='))).toMatch(/fp=[0-9a-f]{12}$/)
        expect(rotated.filter((line, index) => line !== before[index])).toEqual([
            `[config] PAYMENT_WEBHOOK_SECRET fp=${fingerprint('rotated-webhook-secret-value')}`,
        ])
        expect(before.join('\n')).not.toContain('webhook-secret-value')
    })
})
