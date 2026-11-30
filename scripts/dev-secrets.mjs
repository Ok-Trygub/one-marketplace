import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const FILE = path.join(import.meta.dirname, '..', '.secrets', 'local.env')

const generate = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const values = {
        SKIP_VAULT: '1',
        NPM_TOKEN: 'local-build-without-registry-auth',
        DB_PASSWORD: 'first-pass',
        JWT_KID: `local-${randomBytes(4).toString('hex')}`,
        JWT_PRIVATE_KEY: Buffer.from(privateKey).toString('base64'),
        JWT_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
        REFRESH_TOKEN_PEPPER: randomBytes(32).toString('base64'),
        PAYMENT_WEBHOOK_SECRET: randomBytes(32).toString('base64'),
    }
    const lines = Object.entries(values).map(([name, value]) => `export ${name}='${value}'`).join('\n')

    mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
    writeFileSync(FILE, `${lines}\n`, { mode: 0o600 })

    return lines
}

console.log(existsSync(FILE) ? readFileSync(FILE, 'utf8').trim() : generate())
