'use strict';

const path = require('node:path');
const { db, destroy_all } = require('../config/db');
const tables = require('../config/db_tables');
const dip_store_default = require('../libs/dip_store');
const pdf_pages_default = require('../libs/pdf_pages');
const display_envelope = require('../libs/display_envelope');
const { parse_display_record } = require('../libs/object_projection');
const { project_for_index } = require('../libs/elasticsearch');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CONCURRENCY = 8;
const COLUMNS = [
    'id',
    'pid',
    'object_type',
    'mime_type',
    'file_name',
    'is_compound',
    'is_published',
    'display_record',
];

function parse_args(argv) {
    const o = { pids: null, execute: false, limit: null, concurrency: 4 };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--execute') o.execute = true;
        else if (a === '--pids') o.pids = split_pids(argv[++i]);
        else if (a === '--limit') o.limit = positive_int(a, argv[++i]);
        else if (a === '--concurrency') o.concurrency = positive_int(a, argv[++i]);
        else throw new Error(`unknown arg: ${a}`);
    }
    if (o.pids !== null) {
        if (o.pids.length === 0) throw new Error('--pids needs <pid>[,<pid>]');
        const bad = o.pids.filter((p) => !UUID_RE.test(p));
        if (bad.length > 0) throw new Error(`--pids must be UUIDs: ${bad.join(', ')}`);
    }
    if (o.concurrency > MAX_CONCURRENCY) {
        throw new Error(`--concurrency can be at most ${MAX_CONCURRENCY}`);
    }
    return o;
}

function split_pids(raw) {
    const list = String(raw || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    return [...new Set(list)];
}

function positive_int(flag, raw) {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${flag} needs a positive integer`);
    return n;
}

function pdf_path_of(row) {
    const doc = project_for_index(row, parse_display_record(row.display_record));
    const parts =
        doc.display_record && Array.isArray(doc.display_record.parts)
            ? doc.display_record.parts
            : [];
    const part = display_envelope.pick_master_part(
        parts.filter((p) => p && pdf_pages_default.is_pdf_path(p.object))
    );
    if (part) return part.object;
    if (pdf_pages_default.is_pdf_path(doc.object)) return doc.object;
    if (pdf_pages_default.is_pdf_path(row.file_name)) return row.file_name;
    return null;
}

function select_candidates({ pids, limit }) {
    const q = db()(tables.objects)
        .select(COLUMNS)
        .whereIn('object_type', ['object', 'compound'])
        .where('is_active', 1)
        .whereNull('pdf_page_count')
        .orderBy('id');
    if (pids) q.whereIn('pid', pids);
    else {
        q.where((w) =>
            w
                .where('mime_type', 'application/pdf')
                .orWhere('file_name', 'like', '%.pdf')
                .orWhere('display_record', 'like', '%.pdf%')
        );
    }
    if (limit) q.limit(limit);
    return q;
}

async function each_limit(items, limit, fn) {
    let next = 0;
    const lane = async () => {
        while (next < items.length) {
            const item = items[next];
            next += 1;
            await fn(item);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

async function save(row, pages, execute) {
    const published = Number(row.is_published) === 1;
    if (!execute) return { saved: true, published };
    const update = published
        ? { pdf_page_count: pages, is_updated: 1, index_attempts: 0, index_error: null }
        : { pdf_page_count: pages };
    const n = await db()(tables.objects)
        .where({ id: row.id, pid: row.pid })
        .whereNull('pdf_page_count')
        .update(update);
    return { saved: n === 1, published };
}

async function count_row(row, args, deps, tally) {
    const { print } = deps;
    let pdf_path;
    try {
        pdf_path = pdf_path_of(row);
    } catch (err) {
        tally.failed++;
        print(`BAD_RECORD  ${row.pid}  ${err.message}`);
        return { pid: row.pid, status: 'BAD_RECORD' };
    }
    if (!pdf_path) {
        tally.no_pdf++;
        print(`NO_PDF      ${row.pid}`);
        return { pid: row.pid, status: 'NO_PDF' };
    }
    const res = await deps.pdf_pages.count(pdf_path, { dip_store: deps.dip_store });
    tally.bytes_read += res.bytes_read;
    const kb = `${Math.round(res.bytes_read / 1024)} KB`;
    if (res.status !== 'OK') {
        tally.failed++;
        print(`${res.status.padEnd(11)} ${row.pid}  ${pdf_path}  (${kb} read)`);
        return { pid: row.pid, path: pdf_path, ...res };
    }
    const { saved, published } = await save(row, res.pages, args.execute);
    if (!saved) {
        tally.skipped++;
        print(`SKIPPED     ${row.pid}  counted by someone else meanwhile; left as is`);
        return { pid: row.pid, path: pdf_path, ...res, status: 'SKIPPED' };
    }
    tally.counted++;
    if (published) tally.reindex++;
    print(
        `${args.execute ? 'SET' : 'WOULD SET'}`.padEnd(12) +
            `${row.pid}  ${res.pages} page(s)  (${kb} read${published ? ', re-index' : ''})`
    );
    return { pid: row.pid, path: pdf_path, ...res };
}

async function run(args, deps = {}) {
    const ctx = {
        dip_store: deps.dip_store || dip_store_default,
        pdf_pages: deps.pdf_pages || pdf_pages_default,
        print: deps.print || ((line) => process.stdout.write(`${line}\n`)),
    };
    const started = Date.now();
    const rows = await select_candidates(args);
    const tally = { counted: 0, reindex: 0, failed: 0, no_pdf: 0, skipped: 0, bytes_read: 0 };
    const results = [];

    if (args.pids) {
        const found = new Set(rows.map((r) => String(r.pid).toLowerCase()));
        for (const pid of args.pids.filter((p) => !found.has(p))) {
            ctx.print(`NOT_FOUND   ${pid}  not an active object without a count`);
            results.push({ pid, status: 'NOT_CANDIDATE' });
        }
    }

    await each_limit(rows, args.concurrency, async (row) => {
        results.push(await count_row(row, args, ctx, tally));
    });

    const mb = (tally.bytes_read / 1048576).toFixed(1);
    const secs = Math.round((Date.now() - started) / 1000);
    ctx.print(
        `\n${rows.length} candidate(s): ${tally.counted} ${args.execute ? 'set' : 'to set'} ` +
            `(${tally.reindex} published, re-indexed), ${tally.failed} failed, ` +
            `${tally.no_pdf} without a PDF, ${tally.skipped} skipped. ${mb} MB read in ${secs} s.`
    );
    if (!args.execute) ctx.print('Dry run: nothing written. Re-run with --execute to apply.');
    return { tally, results };
}

async function main() {
    const args = parse_args(process.argv);
    if (!dip_store_default.is_configured()) {
        process.stderr.write('DIP_STORE_* configuration incomplete - see .env-example.\n');
        return 1;
    }
    const { tally } = await run(args);
    return tally.failed > 0 ? 1 : 0;
}

if (require.main === module) {
    require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
    main()
        .then(async (code) => {
            await destroy_all();
            process.exit(code);
        })
        .catch(async (err) => {
            process.stderr.write(`\n${err.stack || err.message}\n`);
            await destroy_all();
            process.exit(1);
        });
}

module.exports = { parse_args, pdf_path_of, select_candidates, run, MAX_CONCURRENCY };
