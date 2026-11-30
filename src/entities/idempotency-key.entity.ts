import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm'

@Entity({ name: 'idempotency_keys' })
export class IdempotencyKey {
    @PrimaryColumn({ type: 'text' })
    scope!: string

    @PrimaryColumn({ type: 'text' })
    key!: string

    @Column({ type: 'text' })
    fingerprint!: string

    @Column({ type: 'integer', name: 'status_code' })
    statusCode!: number

    @Column({ type: 'jsonb' })
    response!: object

    @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
    createdAt!: Date
}
