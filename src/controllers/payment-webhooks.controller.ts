import { Body, Controller, HttpCode, NotFoundException, Post, Res, UnprocessableEntityException, UseGuards } from '@nestjs/common'
import type { Response } from 'express'
import { WebhookSignatureGuard } from '../payments/webhook-signature.guard'
import { WalletService } from '../services/wallet.service'

export type PaymentWebhookBody = {
    id: string
    type: 'top_up.succeeded'
    data: {
        top_up_id: string
        amount_cents: number
    }
}

export type PaymentWebhookResponse = {
    event_id: string
    outcome: 'credited' | 'already_settled'
    duplicate: boolean
}

@Controller('webhooks')
export class PaymentWebhooksController {
    constructor(private readonly wallet: WalletService) {}

    @Post('payments')
    @HttpCode(200)
    @UseGuards(WebhookSignatureGuard)
    async receive(
        @Body() body: PaymentWebhookBody,
        @Res({ passthrough: true }) response: Response,
    ): Promise<PaymentWebhookResponse> {
        const applied = await this.wallet.applyEvent({
            eventId: body.id,
            type: body.type,
            topUpId: body.data.top_up_id,
            amount: body.data.amount_cents,
        })

        if (applied.duplicate) {
            response.set('Webhook-Duplicate', 'true')
        }

        if (applied.outcome === 'unknown_top_up') {
            throw new NotFoundException(`Top-up '${body.data.top_up_id}' was not found`)
        }

        if (applied.outcome === 'amount_mismatch') {
            throw new UnprocessableEntityException(
                `Amount ${body.data.amount_cents} does not match the frozen amount of top-up '${body.data.top_up_id}'`,
            )
        }

        return { event_id: body.id, outcome: applied.outcome, duplicate: applied.duplicate }
    }
}
