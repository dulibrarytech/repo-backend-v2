'use strict';

const { parentPort, workerData } = require('node:worker_threads');

async function main() {
    const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const transport = new pdf.PDFDataRangeTransport(workerData.length, null);
    transport.requestDataRange = (begin, end) => {
        parentPort.postMessage({ type: 'range', begin, end });
    };
    parentPort.on('message', (msg) => {
        if (msg.type === 'data') transport.onDataRange(msg.begin, msg.bytes);
    });
    try {
        const doc = await pdf.getDocument({
            range: transport,
            rangeChunkSize: workerData.chunk_bytes,
            disableAutoFetch: true,
            disableStream: true,
            isEvalSupported: false,
            isOffscreenCanvasSupported: false,
            verbosity: pdf.VerbosityLevel.ERRORS,
        }).promise;
        parentPort.postMessage({ type: 'pages', pages: doc.numPages });
    } catch (err) {
        parentPort.postMessage({ type: 'failed', name: err && err.name });
    }
}

main().catch(() => parentPort.postMessage({ type: 'error' }));
