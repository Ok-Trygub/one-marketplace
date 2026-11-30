import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWalletTopUpsAndIdempotencyKeys1796045769174 implements MigrationInterface {
    name = 'AddWalletTopUpsAndIdempotencyKeys1796045769174'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "idempotency_keys" ("scope" text NOT NULL, "key" text NOT NULL, "fingerprint" text NOT NULL, "status_code" integer NOT NULL, "response" jsonb NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_15de2f76fa9f27ad8f330983607" PRIMARY KEY ("scope", "key"))`);
        await queryRunner.query(`CREATE TABLE "wallet_top_ups" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "user_id" bigint NOT NULL, "amount" integer NOT NULL, "status" text NOT NULL DEFAULT 'pending', "idempotency_key" text NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "settled_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "wallet_top_ups_settled_at_check" CHECK ((status = 'succeeded') = (settled_at IS NOT NULL)), CONSTRAINT "wallet_top_ups_status_check" CHECK (status IN ('pending', 'succeeded')), CONSTRAINT "wallet_top_ups_amount_check" CHECK (amount > 0), CONSTRAINT "PK_79309eb20bfffd86c5cd67da5cf" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE UNIQUE INDEX "wallet_top_ups_user_id_idempotency_key_key" ON "wallet_top_ups"  ("user_id", "idempotency_key") `);
        await queryRunner.query(`CREATE TABLE "payment_webhook_events" ("event_id" text NOT NULL, "type" text NOT NULL, "top_up_id" text NOT NULL, "amount" integer NOT NULL, "outcome" text NOT NULL, "received_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "payment_webhook_events_outcome_check" CHECK (outcome IN ('credited', 'amount_mismatch', 'unknown_top_up', 'already_settled')), CONSTRAINT "PK_41e1ecd75f1b02632700c536edb" PRIMARY KEY ("event_id"))`);
        await queryRunner.query(`CREATE INDEX "payment_webhook_events_top_up_id_idx" ON "payment_webhook_events"  ("top_up_id") `);
        await queryRunner.query(`ALTER TABLE "wallet_top_ups" ADD CONSTRAINT "FK_116b36de625de2d236387c17223" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "wallet_top_ups" DROP CONSTRAINT "FK_116b36de625de2d236387c17223"`);
        await queryRunner.query(`DROP INDEX "public"."payment_webhook_events_top_up_id_idx"`);
        await queryRunner.query(`DROP TABLE "payment_webhook_events"`);
        await queryRunner.query(`DROP INDEX "public"."wallet_top_ups_user_id_idempotency_key_key"`);
        await queryRunner.query(`DROP TABLE "wallet_top_ups"`);
        await queryRunner.query(`DROP TABLE "idempotency_keys"`);
    }

}
