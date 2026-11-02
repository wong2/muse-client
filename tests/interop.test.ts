import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { NoiseConnection } from '../src/connection.js';
import type { MuseResponse } from '../src/connection.js';
import { chatRequest } from '../src/message.js';

test('independent Python peer: multiplexing, chunking, cancellation, resets and disconnects', {
  skip: !process.env.MUSE_TEST_PYTHON || !process.env.MUSE_GADGET_SDK,
  timeout: 15000,
}, async (t) => {
  const server = spawn(process.env.MUSE_TEST_PYTHON!, [fileURLToPath(new URL('./reference_server.py', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr: Buffer[] = [];
  server.stderr.on('data', (data: Buffer) => stderr.push(data));
  let connection: NoiseConnection | undefined;
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Reference server startup timed out')), 5000);
      server.once('error', (error) => { clearTimeout(timer); reject(error); });
      server.once('exit', () => { clearTimeout(timer); reject(new Error(Buffer.concat(stderr).toString())); });
      server.stdout.once('data', (data: Buffer) => { clearTimeout(timer); resolve(Number(data.toString().trim())); });
    });
    connection = await NoiseConnection.connect(`ws://127.0.0.1:${port}`, 'test-only');
    async function collect(response: MuseResponse): Promise<Buffer> {
      const chunks: Buffer[] = [];
      for await (const chunk of response.body) chunks.push(chunk);
      return Buffer.concat(chunks);
    }
    const replies = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
      const response = await connection!.open('/echo', { index, text: '你好' });
      return JSON.parse((await collect(response)).toString());
    }));
    assert.deepEqual(replies, Array.from({ length: 8 }, (_, index) => ({ index, text: '你好' })));
    // The independent upstream decoder checks request headers, 16 KiB BodyChunks,
    // end_body and full byte preservation for a maximum-size picture.
    const imageBody = await chatRequest('Describe this image', { images: [{
      data: Buffer.alloc(2 * 1024 * 1024, 0xab), filename: 'photo.jpg', mimeType: 'image/jpeg',
    }] });
    assert.deepEqual(JSON.parse((await collect(await connection.open('/echo', imageBody))).toString()), imageBody);
    for (const size of [64 * 1024, 64 * 1024 + 1]) {
      const body = 'x'.repeat(size - 2); // Account for the JSON string's quotes.
      const info = JSON.parse((await collect(await connection.open('/upload-info', body))).toString());
      assert.equal(info.bytes, size);
      assert.deepEqual(info.chunks, size === 64 * 1024 ? [] : [16384, 16384, 16384, 16384, 1]);
    }
    const concurrent = await Promise.all([imageBody, { text: 'during upload' }, imageBody].map(async (body) =>
      JSON.parse((await collect(await connection!.open('/echo', body))).toString())));
    assert.deepEqual(concurrent, [imageBody, { text: 'during upload' }, imageBody]);
    assert.deepEqual(await collect(await connection.open('/split', {})), Buffer.alloc(180000, 'x'));
    const slowConsumer = await connection.open('/overflow', {});
    // This response follows the flood on the wire, so the overflowing stream has failed.
    const healthy = await connection.open('/echo', { still: 'connected' });
    assert.deepEqual(JSON.parse((await collect(healthy)).toString()), { still: 'connected' });
    await assert.rejects(collect(slowConsumer), /consumer is too slow/);
    assert.equal(JSON.parse((await collect(await connection.open('/reset-count', {}))).toString()).count, 1);
    // Cancel once a body chunk is encrypted and queued, before its write completes.
    // The next request must still decrypt, and the peer must receive a stream reset.
    const uploadAbort = new AbortController();
    const originalSend = WebSocket.prototype.send;
    let sent = 0;
    const sendMock = t.mock.method(WebSocket.prototype, 'send', function (this: WebSocket, ...args: Parameters<WebSocket['send']>) {
      originalSend.apply(this, args);
      if (++sent === 2) uploadAbort.abort();
    });
    await assert.rejects(connection.open('/echo', imageBody, { signal: uploadAbort.signal }), /cancelled/);
    sendMock.mock.restore();
    assert.equal(sent, 3); // Request headers, one body chunk, and reset; no remaining chunks.
    assert.deepEqual(JSON.parse((await collect(await connection.open('/echo', { after: 'cancel' }))).toString()), { after: 'cancel' });
    assert.equal(JSON.parse((await collect(await connection.open('/reset-count', {}))).toString()).count, 2);
    await assert.rejects(connection.open('/noheaders', {}, { signal: AbortSignal.timeout(30) }), /cancelled/);
    const abort = new AbortController();
    const slow = await connection.open('/slow', {}, { signal: abort.signal });
    const waiting = collect(slow);
    abort.abort();
    await assert.rejects(waiting, /cancelled/);
    await assert.rejects(connection.open('/reset', {}), /reset/);
    assert.equal((await connection.open('/still-works', {})).status, 200);
    const live = await connection.open('/slow', {});
    const reading = assert.rejects(collect(live), /closed/);
    await assert.rejects(connection.open('/disconnect', {}), /closed/);
    await reading;
  } finally {
    connection?.close();
    if (server.exitCode === null) { const exited = once(server, 'exit'); server.kill(); await exited; }
  }
});
