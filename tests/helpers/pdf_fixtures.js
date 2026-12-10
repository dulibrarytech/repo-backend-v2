'use strict';

const { createHash } = require('node:crypto');

const HEADER = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';

function writer() {
    const chunks = [];
    const offsets = new Map();
    let length = 0;
    const w = {
        offsets,
        get length() {
            return length;
        },
        put(data) {
            const b = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
            chunks.push(b);
            length += b.length;
        },
        obj(num, body) {
            offsets.set(num, length);
            w.put(`${num} 0 obj\n${body}\nendobj\n`);
        },
        bytes() {
            return Buffer.concat(chunks);
        },
    };
    return w;
}

function page(parent) {
    return `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 612 792] >>`;
}

function kids(first, count) {
    return Array.from({ length: count }, (_, i) => `${first + i} 0 R`).join(' ');
}

function filler(bytes) {
    return `<< /Length ${bytes} >>\nstream\n${'x'.repeat(bytes)}\nendstream`;
}

function entry(offset) {
    return `${String(offset || 0).padStart(10, '0')} 00000 n \n`;
}

function xref_table(offsets, size) {
    let s = `xref\n0 ${size}\n0000000000 65535 f \n`;
    for (let n = 1; n < size; n++) s += entry(offsets.get(n));
    return s;
}

function build_classic(pages, pad_bytes) {
    const w = writer();
    w.put(HEADER);
    w.obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    const size = 3 + pages + (pad_bytes > 0 ? 1 : 0);
    if (pad_bytes > 0) w.obj(3 + pages, filler(pad_bytes));
    w.obj(2, `<< /Type /Pages /Kids [${kids(3, pages)}] /Count ${pages} >>`);
    for (let i = 0; i < pages; i++) w.obj(3 + i, page(2));
    const xref_at = w.length;
    w.put(xref_table(w.offsets, size));
    w.put(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref_at}\n%%EOF\n`);
    return { bytes: w.bytes(), xref_at, size };
}

function classic(pages, { pad_bytes = 0 } = {}) {
    return build_classic(pages, pad_bytes).bytes;
}

function linearized(pages, { pad_bytes = 0 } = {}) {
    const size = 4 + pages + (pad_bytes > 0 ? 1 : 0);
    const build = (v) => {
        const w = writer();
        const num = (n) => String(n).padEnd(10, ' ');
        w.put(HEADER);
        w.obj(
            1,
            `<< /Linearized 1 /L ${num(v.length)} /H [ ${num(v.xref_at)} ${num(1)} ] /O 4 /E ${num(v.end_first)} /N ${pages} /T ${num(v.xref_at)} >>`
        );
        const xref_at = w.length;
        w.put(xref_table(v.offsets, size));
        w.put(`trailer\n<< /Size ${size} /Root 2 0 R >>\n`);
        w.obj(2, '<< /Type /Catalog /Pages 3 0 R >>');
        w.obj(3, `<< /Type /Pages /Kids [${kids(4, pages)}] /Count ${pages} >>`);
        w.obj(4, page(3));
        const end_first = w.length;
        if (pad_bytes > 0) w.obj(4 + pages, filler(pad_bytes));
        for (let i = 1; i < pages; i++) w.obj(4 + i, page(3));
        w.put(`startxref\n${xref_at}\n%%EOF\n`);
        return { w, xref_at, end_first };
    };
    const first = build({ length: 1, xref_at: 1, end_first: 1, offsets: new Map() });
    const second = build({
        length: first.w.length,
        xref_at: first.xref_at,
        end_first: first.end_first,
        offsets: first.w.offsets,
    });
    if (second.w.length !== first.w.length) throw new Error('linearized fixture length drifted');
    return second.w.bytes();
}

function xref_stream(pages, { pad_bytes = 0 } = {}) {
    const w = writer();
    w.put('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n');
    const packed = [
        [1, '<< /Type /Catalog /Pages 2 0 R >>'],
        [2, `<< /Type /Pages /Kids [${kids(3, pages)}] /Count ${pages} >>`],
        ...Array.from({ length: pages }, (_, i) => [3 + i, page(2)]),
    ];
    let header = '';
    let body = '';
    for (const [n, text] of packed) {
        header += `${n} ${body.length} `;
        body += `${text}\n`;
    }
    const objstm = 3 + pages;
    const filler_num = pad_bytes > 0 ? objstm + 1 : null;
    const xref_num = (filler_num || objstm) + 1;
    const size = xref_num + 1;
    if (filler_num) w.obj(filler_num, filler(pad_bytes));
    const content = header + body;
    w.obj(
        objstm,
        `<< /Type /ObjStm /N ${packed.length} /First ${header.length} /Length ${content.length} >>\nstream\n${content}\nendstream`
    );
    const xref_at = w.length;
    const entries = Buffer.alloc(size * 7);
    const put = (n, type, field2, field3) => {
        entries.writeUInt8(type, n * 7);
        entries.writeUInt32BE(field2, n * 7 + 1);
        entries.writeUInt16BE(field3, n * 7 + 5);
    };
    put(0, 0, 0, 65535);
    packed.forEach(([n], index) => put(n, 2, objstm, index));
    put(objstm, 1, w.offsets.get(objstm), 0);
    if (filler_num) put(filler_num, 1, w.offsets.get(filler_num), 0);
    put(xref_num, 1, xref_at, 0);
    w.put(
        `${xref_num} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Root 1 0 R /Length ${entries.length} >>\nstream\n`
    );
    w.put(entries);
    w.put(`\nendstream\nendobj\nstartxref\n${xref_at}\n%%EOF\n`);
    return w.bytes();
}

function incremental(pages, added) {
    const base = build_classic(pages, 0);
    const w = writer();
    w.put(base.bytes);
    const first_new = base.size;
    for (let i = 0; i < added; i++) w.obj(first_new + i, page(2));
    w.obj(
        2,
        `<< /Type /Pages /Kids [${kids(3, pages)} ${kids(first_new, added)}] /Count ${pages + added} >>`
    );
    const xref_at = w.length;
    let table = `xref\n0 1\n0000000000 65535 f \n2 1\n${entry(w.offsets.get(2))}${first_new} ${added}\n`;
    for (let i = 0; i < added; i++) table += entry(w.offsets.get(first_new + i));
    w.put(table);
    w.put(
        `trailer\n<< /Size ${first_new + added} /Root 1 0 R /Prev ${base.xref_at} >>\nstartxref\n${xref_at}\n%%EOF\n`
    );
    return w.bytes();
}

const PASSWORD_PAD = Buffer.from(
    '28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a',
    'hex'
);

function rc4(key, data) {
    const s = Array.from({ length: 256 }, (_, i) => i);
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + s[i] + key[i % key.length]) & 255;
        [s[i], s[j]] = [s[j], s[i]];
    }
    const out = Buffer.alloc(data.length);
    let i = 0;
    j = 0;
    for (let k = 0; k < data.length; k++) {
        i = (i + 1) & 255;
        j = (j + s[i]) & 255;
        [s[i], s[j]] = [s[j], s[i]];
        out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
    }
    return out;
}

function padded(password) {
    return Buffer.concat([Buffer.from(password, 'latin1'), PASSWORD_PAD]).subarray(0, 32);
}

function md5(...parts) {
    const h = createHash('md5');
    for (const p of parts) h.update(p);
    return h.digest();
}

function encrypted(pages, { user = 'secret', owner = 'owner' } = {}) {
    const id = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const flags = Buffer.alloc(4);
    flags.writeInt32LE(-4);
    const o = rc4(md5(padded(owner)).subarray(0, 5), padded(user));
    const key = md5(padded(user), o, flags, id).subarray(0, 5);
    const u = rc4(key, PASSWORD_PAD);
    const w = writer();
    w.put(HEADER);
    w.obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    w.obj(2, `<< /Type /Pages /Kids [${kids(3, pages)}] /Count ${pages} >>`);
    for (let i = 0; i < pages; i++) w.obj(3 + i, page(2));
    const encrypt_num = 3 + pages;
    w.obj(
        encrypt_num,
        `<< /Filter /Standard /V 1 /R 2 /O <${o.toString('hex')}> /U <${u.toString('hex')}> /P -4 >>`
    );
    const size = encrypt_num + 1;
    const xref_at = w.length;
    w.put(xref_table(w.offsets, size));
    w.put(
        `trailer\n<< /Size ${size} /Root 1 0 R /Encrypt ${encrypt_num} 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>] >>\nstartxref\n${xref_at}\n%%EOF\n`
    );
    return w.bytes();
}

function corrupt(bytes = 4096) {
    return Buffer.concat([
        Buffer.from('%PDF-1.4\n'),
        Buffer.alloc(bytes, 'x'),
        Buffer.from('\n%%EOF\n'),
    ]);
}

function fake_dip_store(bytes, { head_status = 200, range_status = 206, delay_ms = 0 } = {}) {
    const calls = { head: [], ranges: [] };
    const wait = (signal) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, delay_ms);
            if (signal) {
                signal.addEventListener(
                    'abort',
                    () => {
                        clearTimeout(timer);
                        reject(new Error('aborted'));
                    },
                    { once: true }
                );
            }
        });
    return {
        calls,
        is_configured: () => true,
        async head(path, opts = {}) {
            calls.head.push({ path, signal: opts.signal });
            if (head_status !== 200) return { status: head_status, data: null, headers: {} };
            return {
                status: 200,
                data: null,
                headers: { 'content-length': String(bytes.length) },
            };
        },
        async get_range(path, start, end, opts = {}) {
            calls.ranges.push({ path, start, end, signal: opts.signal });
            if (delay_ms > 0) await wait(opts.signal);
            if (range_status !== 206) return { status: range_status, data: null, headers: {} };
            return { status: 206, data: new Uint8Array(bytes.subarray(start, end)), headers: {} };
        },
    };
}

module.exports = {
    classic,
    linearized,
    xref_stream,
    incremental,
    encrypted,
    corrupt,
    fake_dip_store,
};
