import type { TopUpStatus } from '../entities/wallet-top-up.entity'
import type { WebhookOutcome } from '../entities/payment-webhook-event.entity'

export type FrozenTopUp = {
    amount: number
    status: TopUpStatus
}

export const settleTopUp = (topUp: FrozenTopUp | null, reportedAmount: number): WebhookOutcome => {
    if (!topUp) {
        return 'unknown_top_up'
    }

    if (topUp.amount !== reportedAmount) {
        return 'amount_mismatch'
    }

    if (topUp.status === 'succeeded') {
        return 'already_settled'
    }

    return 'credited'
}
