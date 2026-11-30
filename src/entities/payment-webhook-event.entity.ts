import { Check, Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm'

export const WEBHOOK_OUTCOMES = ['credited', 'amount_mismatch', 'unknown_top_up', 'already_settled'] as const

export type WebhookOutcome = (typeof WEBHOOK_OUTCOMES)[number]

@Entity({ name: 'payment_webhook_events' })
@Check(
    'payment_webhook_events_outcome_check',
    "outcome IN ('credited', 'amount_mismatch', 'unknown_top_up', 'already_settled')",
)
@Index('payment_webhook_events_top_up_id_idx', ['topUpId'])
export class PaymentWebhookEvent {
    @PrimaryColumn({ type: 'text', name: 'event_id' })
    eventId!: string

    @Column({ type: 'text' })
    type!: string

    @Column({ type: 'text', name: 'top_up_id' })
    topUpId!: string

    @Column({ type: 'integer' })
    amount!: number

    @Column({ type: 'text' })
    outcome!: WebhookOutcome

    @CreateDateColumn({ type: 'timestamptz', name: 'received_at' })
    receivedAt!: Date
}
