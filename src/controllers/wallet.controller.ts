import {
    Body,
    Controller,
    ForbiddenException,
    Get,
    Headers,
    HttpCode,
    NotFoundException,
    Param,
    Post,
    Res,
    UnprocessableEntityException,
    UseGuards,
} from '@nestjs/common'
import type { Response } from 'express'
import { AuthGuard } from '../auth/auth.guard'
import type { AuthenticatedUser } from '../auth/authenticated-user'
import { CurrentUser } from '../auth/current-user.decorator'
import { WalletError, WalletService } from '../services/wallet.service'
import type { WalletTopUp } from '../entities/wallet-top-up.entity'
import { layerLogger } from '../observability/logger'

const log = layerLogger('wallet.controller')

export type TopUpResponse = {
    id: string
    amount_cents: number
    status: string
    created_at: string
    settled_at: string | null
}

export type CreateTopUpBody = {
    amount_cents: number
}

export const toTopUpResponse = (topUp: WalletTopUp): TopUpResponse => ({
    id: topUp.id,
    amount_cents: topUp.amount,
    status: topUp.status,
    created_at: topUp.createdAt.toISOString(),
    settled_at: topUp.settledAt ? topUp.settledAt.toISOString() : null,
})

export const translateWalletError = (error: unknown): never => {
    if (error instanceof WalletError) {
        if (error.reason === 'TOP_UP_NOT_FOUND') {
            throw new NotFoundException(error.message)
        }

        if (error.reason === 'TOP_UP_FORBIDDEN') {
            throw new ForbiddenException(error.message)
        }

        throw new UnprocessableEntityException(error.message)
    }

    throw error
}

@Controller('wallet')
@UseGuards(AuthGuard)
export class WalletController {
    constructor(private readonly wallet: WalletService) {}

    @Get()
    async get(@CurrentUser() user: AuthenticatedUser): Promise<{ balance_cents: number }> {
        return { balance_cents: await this.wallet.balance(user.id) }
    }

    @Post('top-ups')
    @HttpCode(201)
    async createTopUp(
        @CurrentUser() user: AuthenticatedUser,
        @Headers('idempotency-key') idempotencyKey: string,
        @Body() body: CreateTopUpBody,
        @Res({ passthrough: true }) response: Response,
    ): Promise<TopUpResponse> {
        log.info({ amount: body.amount_cents }, 'create top-up request')

        const created = await this.wallet
            .createTopUp(user.id, body.amount_cents, idempotencyKey)
            .catch(translateWalletError)

        if (created.replay) {
            response.set('Idempotency-Replay', 'true')
        }

        return toTopUpResponse(created.topUp)
    }

    @Get('top-ups/:id')
    async getTopUp(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<TopUpResponse> {
        return toTopUpResponse(await this.wallet.findTopUp(user.id, id).catch(translateWalletError))
    }
}
