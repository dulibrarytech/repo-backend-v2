'use strict';

const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const dip_store_default = require('./dip_store');

const CHUNK_BYTES = 16384;
const BUDGET_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 60000;
const WORKER_FILE = join(__dirname, 'pdf_pages_worker.js');

function is_pdf_path(path) {
    return typeof path === 'string' && /\.pdf$/i.test(path);
}

function start_worker({ path, length, store, budget_bytes, signal, out, finish }) {
    const worker = new Worker(WORKER_FILE, {
        workerData: { length, chunk_bytes: CHUNK_BYTES },
        resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let requested = 0;
    const fetch_range = (begin, end) => {
        requested += end - begin;
        if (requested > budget_bytes) {
            finish('BUDGET');
            return;
        }
        store.get_range(path, begin, end, { signal }).then(
            (res) => {
                if (out.status) return;
                if (res.status !== 206 || !res.data) {
                    finish(res.status === 404 ? 'NOT_FOUND' : 'FETCH_ERROR');
                    return;
                }
                const bytes = new Uint8Array(res.data);
                out.bytes_read += bytes.length;
                worker.postMessage({ type: 'data', begin, bytes }, [bytes.buffer]);
            },
            () => finish('FETCH_ERROR')
        );
    };
    worker.on('message', (msg) => {
        if (out.status) return;
        if (msg.type === 'range') fetch_range(msg.begin, msg.end);
        else if (msg.type === 'pages') {
            if (Number.isSafeInteger(msg.pages) && msg.pages > 0) finish('OK', msg.pages);
            else finish('PARSE_ERROR');
        } else if (msg.type === 'failed') {
            finish(msg.name === 'PasswordException' ? 'ENCRYPTED' : 'PARSE_ERROR');
        } else finish('ERROR');
    });
    worker.on('error', () => finish('ERROR'));
    worker.on('exit', () => finish('ERROR'));
    return worker;
}

async function count(path, options = {}) {
    const store = options.dip_store || dip_store_default;
    const out = { pages: null, bytes_read: 0, status: null };
    if (!is_pdf_path(path)) return { ...out, status: 'NOT_PDF' };
    if (!store.is_configured()) return { ...out, status: 'NOT_CONFIGURED' };
    if (options.signal && options.signal.aborted) return { ...out, status: 'ABORTED' };

    const controller = new AbortController();
    const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
    let worker = null;
    let done = null;
    const ended = new Promise((resolve) => {
        done = resolve;
    });
    const finish = (status, pages = null) => {
        if (out.status) return;
        out.status = status;
        out.pages = pages;
        controller.abort();
        done();
    };
    const on_abort = () => finish('ABORTED');
    if (options.signal) options.signal.addEventListener('abort', on_abort, { once: true });
    const timer = setTimeout(() => finish('TIMEOUT'), options.timeout_ms || TIMEOUT_MS);

    try {
        const head = await Promise.race([store.head(path, { signal }).catch(() => null), ended]);
        if (!out.status) {
            const length = Number(head && head.headers && head.headers['content-length']);
            if (!head) finish('FETCH_ERROR');
            else if (head.status === 404) finish('NOT_FOUND');
            else if (head.status !== 200) finish('FETCH_ERROR');
            else if (!Number.isSafeInteger(length) || length <= 0) finish('PARSE_ERROR');
            else {
                worker = start_worker({
                    path,
                    length,
                    store,
                    budget_bytes: options.budget_bytes || BUDGET_BYTES,
                    signal,
                    out,
                    finish,
                });
            }
        }
        await ended;
        return { ...out };
    } finally {
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', on_abort);
        controller.abort();
        if (worker) await worker.terminate().catch(() => {});
    }
}

module.exports = {
    count,
    is_pdf_path,
    CHUNK_BYTES,
    BUDGET_BYTES,
    TIMEOUT_MS,
};
