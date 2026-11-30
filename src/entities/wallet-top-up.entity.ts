import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm'
import { User } from './user.entity'

export const TOP_UP_STATUSES = ['pending', 'succeeded'] as const

export type TopUpStatus = (typeof TOP_UP_STATUSES)[number]

@Entity({ name: 'wallet_top_ups' })
@Check('wallet_top_ups_amount_check', 'amount > 0')
@Check('wallet_top_ups_status_check', "status IN ('pending', 'succeeded')")
@Check('wallet_top_ups_settled_at_check', "(status = 'succeeded') = (settled_at IS NOT NULL)")
@Index('wallet_top_ups_user_id_idempotency_key_key', ['userId', 'idempotencyKey'], { unique: true })
export class WalletTopUp {
    @PrimaryGeneratedColumn('uuid')
    id!: string

    @Column({ type: 'bigint', name: 'user_id' })
    userId!: string

    @ManyToOne(() => User, { onDelete: 'RESTRICT', nullable: false })
    @JoinColumn({ name: 'user_id' })
    user!: User

    @Column({ type: 'integer' })
    amount!: number

    @Column({ type: 'text', default: 'pending' })
    status!: TopUpStatus

    @Column({ type: 'text', name: 'idempotency_key' })
    idempotencyKey!: string

    @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
    createdAt!: Date

    @Column({ type: 'timestamptz', name: 'settled_at', nullable: true })
    settledAt!: Date | null
}
