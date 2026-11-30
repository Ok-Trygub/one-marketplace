import { Injectable, UnauthorizedException } from '@nestjs/common'
import type { CanActivate, ExecutionContext } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Request } from 'express'
import type { Env } from '../config/env.schema'
import { SIGNATURE_HEADER, verifySignature } from './webhook-signature'
import { layerLogger } from '../observability/logger'

const log = layerLogger('payments.webhook')

export type RawBodyRequest = Request & { rawBody?: Buffer }

@Injectable()
export class WebhookSignatureGuard implements CanActivate {
    constructor(private readonly config: ConfigService<Env, true>) {}

    canActivate(context: ExecutionContext): boolean {
        const request = context.switchToHttp().getRequest<RawBodyRequest>()
        const check = verifySignature(
            this.config.get('PAYMENT_WEBHOOK_SECRET', { infer: true }),
            request.header(SIGNATURE_HEADER),
            request.rawBody,
            Math.floor(Date.now() / 1000),
        )

        if (check !== 'valid') {
            log.warn({ check }, 'payment webhook rejected by signature check')

            throw new UnauthorizedException(`Payment-Signature check failed: ${check}`)
        }

        return true
    }
}
