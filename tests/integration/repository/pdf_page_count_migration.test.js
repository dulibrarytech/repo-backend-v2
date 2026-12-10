'use strict';

const db_helper = require('../../helpers/db');
const { db } = require('../../../config/db');
const tables = require('../../../config/db_tables');
const migration = require('../../../knex/migrations/repo/20261208000001_pdf_page_count');

describe('migration 20261208000001_pdf_page_count', () => {
    beforeAll(async () => {
        await db_helper.setup_schema();
    });
    afterAll(async () => {
        await db_helper.teardown();
    });

    it('adds an empty pdf_page_count column; down removes it; both steps can re-run', async () => {
        const has_column = () => db().schema.hasColumn(tables.objects, 'pdf_page_count');
        expect(await has_column()).toBe(true);
        const seeded = await db_helper.seed_object({});
        expect(
            (await db()(tables.objects).where({ id: seeded.id }).first()).pdf_page_count
        ).toBeNull();

        await migration.down(db());
        await migration.down(db());
        expect(await has_column()).toBe(false);

        await migration.up(db());
        await migration.up(db());
        expect(await has_column()).toBe(true);
        const row = await db()(tables.objects).where({ id: seeded.id }).first();
        expect(row.pid).toBe(seeded.pid);
        expect(row.pdf_page_count).toBeNull();
    });
});
