'use strict';

const pdf_pages = require('../../../libs/pdf_pages');
const dip_store = require('../../../libs/dip_store');
const fx = require('../../helpers/pdf_fixtures');

const PATH = 'aabb/folder-A/objects/aaa-111-report.pdf';
const MB = 1048576;

function hanging_head() {
    return {
        calls: { head: [], ranges: [] },
        is_configured: () => true,
        head(path, opts = {}) {
            this.calls.head.push({ path, signal: opts.signal });
            return new Promise((resolve, reject) => {
                opts.signal.addEventListener('abort', () => reject(new Error('aborted')), {
                    once: true,
                });
            });
        },
        get_range() {
            throw new Error('no range expected');
        },
    };
}

describe('libs/pdf_pages', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('is_pdf_path', () => {
        it('matches a .pdf extension in any case', () => {
            expect(pdf_pages.is_pdf_path('a/objects/x.pdf')).toBe(true);
            expect(pdf_pages.is_pdf_path('a/objects/X.PDF')).toBe(true);
            expect(pdf_pages.is_pdf_path('a/objects/x.pdf.tif')).toBe(false);
            expect(pdf_pages.is_pdf_path('a/objects/x.tif')).toBe(false);
            expect(pdf_pages.is_pdf_path('')).toBe(false);
            expect(pdf_pages.is_pdf_path(null)).toBe(false);
            expect(pdf_pages.is_pdf_path(42)).toBe(false);
        });
    });

    describe('count', () => {
        it.each([
            ['a classic xref table', () => fx.classic(7, { pad_bytes: MB }), 7],
            ['a linearized file', () => fx.linearized(9, { pad_bytes: MB }), 9],
            ['an xref stream with object streams', () => fx.xref_stream(5, { pad_bytes: MB }), 5],
            ['an incremental update', () => fx.incremental(3, 2), 5],
            ['a one-page file', () => fx.classic(1), 1],
        ])('counts the pages of %s', async (_, make, pages) => {
            const store = fx.fake_dip_store(make());
            const res = await pdf_pages.count(PATH, { dip_store: store });
            expect(res).toEqual({ pages, bytes_read: expect.any(Number), status: 'OK' });
            expect(res.bytes_read).toBeGreaterThan(0);
            expect(store.calls.head.map((c) => c.path)).toEqual([PATH]);
            expect(store.calls.ranges.every((c) => c.path === PATH)).toBe(true);
        });

        it('reads a small part of a large file, in ranges', async () => {
            const bytes = fx.classic(7, { pad_bytes: 4 * MB });
            const store = fx.fake_dip_store(bytes);
            const res = await pdf_pages.count(PATH, { dip_store: store });
            expect(res.status).toBe('OK');
            expect(res.bytes_read).toBeLessThan(bytes.length / 16);
            const requested = store.calls.ranges.reduce((n, c) => n + (c.end - c.start), 0);
            expect(res.bytes_read).toBe(requested);
        });

        it('counts several files at once', async () => {
            const sizes = [2, 3, 5, 8];
            const out = await Promise.all(
                sizes.map((n) =>
                    pdf_pages.count(PATH, {
                        dip_store: fx.fake_dip_store(fx.classic(n, { pad_bytes: 200000 })),
                    })
                )
            );
            expect(out.map((r) => r.pages)).toEqual(sizes);
        });

        it('ends its own reads once it has the answer', async () => {
            const store = fx.fake_dip_store(fx.classic(3));
            await pdf_pages.count(PATH, { dip_store: store });
            expect(store.calls.head[0].signal.aborted).toBe(true);
            expect(store.calls.ranges.every((c) => c.signal.aborted)).toBe(true);
        });

        it('reports ENCRYPTED for a password-protected file', async () => {
            const res = await pdf_pages.count(PATH, {
                dip_store: fx.fake_dip_store(fx.encrypted(3)),
            });
            expect(res).toMatchObject({ pages: null, status: 'ENCRYPTED' });
        });

        it('reports PARSE_ERROR for a file that is not a readable PDF', async () => {
            const res = await pdf_pages.count(PATH, { dip_store: fx.fake_dip_store(fx.corrupt()) });
            expect(res).toMatchObject({ pages: null, status: 'PARSE_ERROR' });
        });

        it('reports PARSE_ERROR when the store gives no usable size', async () => {
            const store = fx.fake_dip_store(fx.classic(3));
            store.head = async () => ({ status: 200, data: null, headers: {} });
            const res = await pdf_pages.count(PATH, { dip_store: store });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'PARSE_ERROR' });
            expect(store.calls.ranges).toHaveLength(0);
        });

        it('reports NOT_FOUND for a missing file without reading it', async () => {
            const store = fx.fake_dip_store(fx.classic(3), { head_status: 404 });
            const res = await pdf_pages.count(PATH, { dip_store: store });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'NOT_FOUND' });
            expect(store.calls.ranges).toHaveLength(0);
        });

        it('reports FETCH_ERROR for any other status', async () => {
            const store = fx.fake_dip_store(fx.classic(3), { head_status: 503 });
            expect(await pdf_pages.count(PATH, { dip_store: store })).toMatchObject({
                status: 'FETCH_ERROR',
            });
        });

        it('reports FETCH_ERROR when the size request throws', async () => {
            const store = fx.fake_dip_store(fx.classic(3));
            store.head = async () => {
                throw new Error('DIP store request failed: ECONNRESET');
            };
            expect(await pdf_pages.count(PATH, { dip_store: store })).toMatchObject({
                status: 'FETCH_ERROR',
            });
        });

        it.each([
            [404, 'NOT_FOUND'],
            [416, 'FETCH_ERROR'],
            [500, 'FETCH_ERROR'],
        ])('reports a %i range answer as %s', async (range_status, status) => {
            const store = fx.fake_dip_store(fx.classic(3), { range_status });
            expect(await pdf_pages.count(PATH, { dip_store: store })).toEqual({
                pages: null,
                bytes_read: 0,
                status,
            });
        });

        it('reports FETCH_ERROR when a range read throws', async () => {
            const store = fx.fake_dip_store(fx.classic(3));
            store.get_range = async () => {
                throw new Error('DIP store ignored the byte range');
            };
            expect(await pdf_pages.count(PATH, { dip_store: store })).toMatchObject({
                status: 'FETCH_ERROR',
            });
        });

        it('stops at the byte budget', async () => {
            const budget_bytes = 128 * 1024;
            const store = fx.fake_dip_store(fx.corrupt(600 * 1024));
            const res = await pdf_pages.count(PATH, { dip_store: store, budget_bytes });
            expect(res).toMatchObject({ pages: null, status: 'BUDGET' });
            expect(res.bytes_read).toBeLessThanOrEqual(budget_bytes);
        });

        it('stops at the time limit and ends the pending read', async () => {
            const store = fx.fake_dip_store(fx.classic(3, { pad_bytes: 200000 }), {
                delay_ms: 30000,
            });
            const started = Date.now();
            const res = await pdf_pages.count(PATH, { dip_store: store, timeout_ms: 1500 });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'TIMEOUT' });
            expect(Date.now() - started).toBeLessThan(5000);
            expect(store.calls.ranges.length).toBeGreaterThan(0);
            expect(store.calls.ranges.every((c) => c.signal.aborted)).toBe(true);
        });

        it('stops at the time limit while the size request hangs', async () => {
            const store = hanging_head();
            const res = await pdf_pages.count(PATH, { dip_store: store, timeout_ms: 100 });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'TIMEOUT' });
            expect(store.calls.head[0].signal.aborted).toBe(true);
        });

        it('stops when the caller aborts', async () => {
            const controller = new AbortController();
            const store = fx.fake_dip_store(fx.classic(3, { pad_bytes: 200000 }), {
                delay_ms: 30000,
            });
            const get_range = store.get_range.bind(store);
            store.get_range = (...args) => {
                queueMicrotask(() => controller.abort());
                return get_range(...args);
            };
            const res = await pdf_pages.count(PATH, {
                dip_store: store,
                signal: controller.signal,
            });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'ABORTED' });
            expect(store.calls.ranges.every((c) => c.signal.aborted)).toBe(true);
        });

        it('returns ABORTED without reading when the caller has already aborted', async () => {
            const store = fx.fake_dip_store(fx.classic(3));
            const res = await pdf_pages.count(PATH, {
                dip_store: store,
                signal: AbortSignal.abort(),
            });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'ABORTED' });
            expect(store.calls.head).toHaveLength(0);
        });

        it('returns NOT_PDF without reading for another file type', async () => {
            const store = fx.fake_dip_store(fx.classic(3));
            const res = await pdf_pages.count('aabb/objects/a.tif', { dip_store: store });
            expect(res).toEqual({ pages: null, bytes_read: 0, status: 'NOT_PDF' });
            expect(store.calls.head).toHaveLength(0);
        });

        it('returns NOT_CONFIGURED when the DIP store is not set up', async () => {
            vi.spyOn(dip_store, 'is_configured').mockReturnValue(false);
            expect(await pdf_pages.count(PATH)).toEqual({
                pages: null,
                bytes_read: 0,
                status: 'NOT_CONFIGURED',
            });
        });
    });
});
