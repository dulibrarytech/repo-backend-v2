'use strict';

const {
    parse_args,
    pdf_path_of,
    MAX_CONCURRENCY,
} = require('../../../scripts/backfill_pdf_page_counts');

const PID = '784ec287-1c2b-4d3e-8f40-5a6b7c8d9e0f';
const argv = (...args) => ['node', 'backfill_pdf_page_counts.js', ...args];

describe('scripts/backfill_pdf_page_counts', () => {
    describe('parse_args', () => {
        it('defaults to a dry run over every candidate, four at a time', () => {
            expect(parse_args(argv())).toEqual({
                pids: null,
                execute: false,
                limit: null,
                concurrency: 4,
            });
        });

        it('reads every flag, folding pids to lower case without repeats', () => {
            expect(
                parse_args(
                    argv(
                        '--execute',
                        '--pids',
                        `${PID.toUpperCase()}, ${PID}`,
                        '--limit',
                        '10',
                        '--concurrency',
                        '2'
                    )
                )
            ).toEqual({ pids: [PID], execute: true, limit: 10, concurrency: 2 });
        });

        it.each([
            [['--pids', ''], /--pids needs/],
            [['--pids', 'not-a-uuid'], /must be UUIDs: not-a-uuid/],
            [['--limit', '0'], /--limit needs a positive integer/],
            [['--limit'], /--limit needs a positive integer/],
            [['--concurrency', '2.5'], /--concurrency needs a positive integer/],
            [['--concurrency', String(MAX_CONCURRENCY + 1)], /at most/],
            [['--force'], /unknown arg: --force/],
        ])('rejects %j', (args, message) => {
            expect(() => parse_args(argv(...args))).toThrow(message);
        });
    });

    describe('pdf_path_of', () => {
        const row = (display_record, extra = {}) => ({
            pid: PID,
            object_type: 'object',
            display_record: JSON.stringify(display_record),
            ...extra,
        });

        it('takes the only PDF part, ahead of a master that is not a PDF', () => {
            const dr = {
                object: 'dip/objects/u0-cover.tif',
                display_record: {
                    parts: [
                        { title: 'cover.tif', object: 'dip/objects/u0-cover.tif' },
                        { title: 'a.pdf', object: 'dip/objects/u1-a.pdf' },
                    ],
                },
            };
            expect(pdf_path_of(row(dr))).toBe('dip/objects/u1-a.pdf');
        });

        it('returns null for a record with more than one PDF', () => {
            const dr = {
                object: 'dip/objects/u0-cover.tif',
                display_record: {
                    parts: [
                        { title: 'b.pdf', object: 'dip/objects/u2-b.pdf' },
                        { title: 'cover.tif', object: 'dip/objects/u0-cover.tif' },
                        { title: 'a.pdf', object: 'dip/objects/u1-a.pdf' },
                    ],
                },
            };
            expect(pdf_path_of(row(dr))).toBeNull();
        });

        it('reads the DIP path from parts merged with the ASpace record', () => {
            const dr = {
                parts: [
                    {
                        uuid: 'u1',
                        file: 'report.pdf',
                        file_id: 'report',
                        type: 'object',
                        object: 'dip/objects/u1-report.pdf',
                    },
                ],
                display_record: { parts: [{ title: 'report.pdf', type: 'application/pdf' }] },
            };
            expect(pdf_path_of(row(dr))).toBe('dip/objects/u1-report.pdf');
        });

        it('takes the object path, which falls back to the file_name column', () => {
            expect(pdf_path_of(row({ object: 'dip/objects/u1-a.pdf', display_record: {} }))).toBe(
                'dip/objects/u1-a.pdf'
            );
            expect(
                pdf_path_of(row({ display_record: {} }, { file_name: 'dip/objects/u1-b.PDF' }))
            ).toBe('dip/objects/u1-b.PDF');
        });

        it('returns null when nothing names a PDF', () => {
            const dr = {
                object: 'dip/objects/u1-a.tif',
                display_record: { parts: [{ title: 'a.tif', object: 'dip/objects/u1-a.tif' }] },
            };
            expect(pdf_path_of(row(dr, { file_name: 'dip/objects/u1-a.tif' }))).toBeNull();
            expect(pdf_path_of(row(null))).toBeNull();
        });
    });
});
