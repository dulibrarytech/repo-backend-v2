'use strict';

const script = require('../../../scripts/backfill_pdf_page_counts');
const db_helper = require('../../helpers/db');
const { db } = require('../../../config/db');
const tables = require('../../../config/db_tables');

const PUBLISHED = 'a0000000-0000-4000-8000-000000000001';
const DRAFT = 'a0000000-0000-4000-8000-000000000002';
const COMPOUND = 'a0000000-0000-4000-8000-000000000003';
const COUNTED = 'a0000000-0000-4000-8000-000000000004';
const INACTIVE = 'a0000000-0000-4000-8000-000000000005';
const TIFF = 'a0000000-0000-4000-8000-000000000006';
const COLLECTION = 'a0000000-0000-4000-8000-000000000007';
const MISSING = 'a0000000-0000-4000-8000-000000000008';
const NO_PATH = 'a0000000-0000-4000-8000-000000000009';
const UNKNOWN = 'a0000000-0000-4000-8000-00000000000a';

const PAGES = {
    'dip/objects/u1-report.pdf': 12,
    'dip/objects/u2-draft.pdf': 4,
    'dip/objects/u3-p1.pdf': 56,
};

const row_of = (pid) => db()(tables.objects).where({ pid }).first();
const envelope = (value) => JSON.stringify(value);

async function seed() {
    const pdf = { mime_type: 'application/pdf' };
    await db_helper.seed_object({
        ...pdf,
        pid: PUBLISHED,
        file_name: 'dip/objects/u1-report.pdf',
        is_published: 1,
        is_indexed: 1,
        index_attempts: 3,
        index_error: 'boom',
        display_record: envelope({ object: 'dip/objects/u1-report.pdf', display_record: {} }),
    });
    await db_helper.seed_object({
        ...pdf,
        pid: DRAFT,
        file_name: 'dip/objects/u2-draft.pdf',
        display_record: envelope({ display_record: {} }),
    });
    await db_helper.seed_object({
        pid: COMPOUND,
        object_type: 'compound',
        is_compound: 1,
        is_published: 1,
        mime_type: 'image/tiff',
        display_record: envelope({
            display_record: {
                is_compound: true,
                parts: [
                    { title: 'p2.pdf', object: 'dip/objects/u4-p2.pdf' },
                    { title: 'p1.pdf', object: 'dip/objects/u3-p1.pdf' },
                ],
            },
        }),
    });
    await db_helper.seed_object({
        ...pdf,
        pid: COUNTED,
        file_name: 'dip/objects/u9-done.pdf',
        pdf_page_count: 5,
    });
    await db_helper.seed_object({
        ...pdf,
        pid: INACTIVE,
        file_name: 'dip/objects/u8-gone.pdf',
        is_active: 0,
    });
    await db_helper.seed_object({
        pid: TIFF,
        mime_type: 'image/tiff',
        file_name: 'dip/objects/u5-a.tif',
        display_record: envelope({ object: 'dip/objects/u5-a.tif', display_record: {} }),
    });
    await db_helper.seed_object({
        pid: COLLECTION,
        object_type: 'collection',
        display_record: envelope({ display_record: { title: 'Guide', notes: 'see guide.pdf' } }),
    });
    await db_helper.seed_object({
        ...pdf,
        pid: MISSING,
        file_name: 'dip/objects/u6-missing.pdf',
    });
    await db_helper.seed_object({ ...pdf, pid: NO_PATH });
}

function counter({ during } = {}) {
    const calls = [];
    return {
        calls,
        async count(path, opts) {
            calls.push({ path, opts });
            if (during) await during(path);
            const pages = PAGES[path];
            if (pages === undefined) return { pages: null, bytes_read: 1024, status: 'NOT_FOUND' };
            return { pages, bytes_read: 65536, status: 'OK' };
        },
    };
}

async function run(args, pdf_pages = counter()) {
    const lines = [];
    const dip_store = { is_configured: () => true };
    const out = await script.run(
        { execute: false, pids: null, limit: null, concurrency: 2, ...args },
        { pdf_pages, dip_store, print: (line) => lines.push(line) }
    );
    return { ...out, lines, pdf_pages, dip_store };
}

describe('scripts/backfill_pdf_page_counts run', () => {
    beforeAll(async () => {
        await db_helper.setup_schema();
    });
    beforeEach(async () => {
        await db_helper.reset_data();
        await seed();
    });
    afterAll(async () => {
        await db_helper.teardown();
    });

    it('counts every active object that names a PDF, and writes nothing on a dry run', async () => {
        const before = await db()(tables.objects).orderBy('id');
        const { tally, lines, pdf_pages, dip_store } = await run({});

        expect(pdf_pages.calls.map((c) => c.path).sort()).toEqual([
            'dip/objects/u1-report.pdf',
            'dip/objects/u2-draft.pdf',
            'dip/objects/u3-p1.pdf',
            'dip/objects/u6-missing.pdf',
        ]);
        expect(pdf_pages.calls.every((c) => c.opts.dip_store === dip_store)).toBe(true);
        expect(tally).toMatchObject({ counted: 3, reindex: 2, failed: 1, no_pdf: 1, skipped: 0 });
        expect(lines.some((l) => l.startsWith('NOT_FOUND') && l.includes(MISSING))).toBe(true);
        expect(lines.some((l) => l.startsWith('NO_PDF') && l.includes(NO_PATH))).toBe(true);
        expect(lines.at(-1)).toMatch(/Dry run: nothing written/);
        expect(await db()(tables.objects).orderBy('id')).toEqual(before);
    });

    it('stores the counts and re-indexes only the published rows', async () => {
        const { tally } = await run({ execute: true });
        expect(tally).toMatchObject({ counted: 3, reindex: 2, failed: 1 });

        expect(await row_of(PUBLISHED)).toMatchObject({
            pdf_page_count: 12,
            is_updated: 1,
            index_attempts: 0,
            index_error: null,
        });
        expect(await row_of(COMPOUND)).toMatchObject({ pdf_page_count: 56, is_updated: 1 });
        const draft = await row_of(DRAFT);
        expect(draft.pdf_page_count).toBe(4);
        expect(draft.is_updated).not.toBe(1);
        expect((await row_of(MISSING)).pdf_page_count).toBeNull();
        expect((await row_of(COUNTED)).pdf_page_count).toBe(5);
        for (const pid of [INACTIVE, TIFF, COLLECTION, NO_PATH]) {
            expect((await row_of(pid)).pdf_page_count).toBeNull();
        }
    });

    it('picks up only what is left on a second run', async () => {
        await run({ execute: true });
        const { pdf_pages, tally } = await run({ execute: true });
        expect(pdf_pages.calls.map((c) => c.path)).toEqual(['dip/objects/u6-missing.pdf']);
        expect(tally).toMatchObject({ counted: 0, failed: 1, no_pdf: 1 });
    });

    it('with --pids, counts only those and names the ones it cannot count', async () => {
        const { pdf_pages, results, tally, lines } = await run({
            pids: [PUBLISHED, TIFF, COUNTED, UNKNOWN],
        });
        expect(pdf_pages.calls.map((c) => c.path)).toEqual(['dip/objects/u1-report.pdf']);
        expect(tally).toMatchObject({ counted: 1, no_pdf: 1 });
        const status = Object.fromEntries(results.map((r) => [r.pid, r.status]));
        expect(status).toEqual({
            [PUBLISHED]: 'OK',
            [TIFF]: 'NO_PDF',
            [COUNTED]: 'NOT_CANDIDATE',
            [UNKNOWN]: 'NOT_CANDIDATE',
        });
        expect(lines.filter((l) => l.startsWith('NOT_FOUND'))).toHaveLength(2);
    });

    it('with --limit, takes the oldest candidates first', async () => {
        const { pdf_pages } = await run({ limit: 2, concurrency: 1 });
        expect(pdf_pages.calls.map((c) => c.path)).toEqual([
            'dip/objects/u1-report.pdf',
            'dip/objects/u2-draft.pdf',
        ]);
    });

    it('leaves a count that another writer stored while it was counting', async () => {
        const pdf_pages = counter({
            during: async (path) => {
                if (path === 'dip/objects/u1-report.pdf') {
                    await db()(tables.objects)
                        .where({ pid: PUBLISHED })
                        .update({ pdf_page_count: 99 });
                }
            },
        });
        const { tally } = await run({ execute: true, pids: [PUBLISHED] }, pdf_pages);
        expect(tally).toMatchObject({ counted: 0, skipped: 1 });
        expect(await row_of(PUBLISHED)).toMatchObject({ pdf_page_count: 99, index_attempts: 3 });
    });
});
