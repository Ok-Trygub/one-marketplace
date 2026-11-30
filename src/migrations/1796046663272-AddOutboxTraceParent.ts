import { MigrationInterface, QueryRunner } from "typeorm";

export class AddOutboxTraceParent1796046663272 implements MigrationInterface {
    name = 'AddOutboxTraceParent1796046663272'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "outbox" ADD "trace_parent" text`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "outbox" DROP COLUMN "trace_parent"`);
    }

}
