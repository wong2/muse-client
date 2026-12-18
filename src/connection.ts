import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { USER_AGENT } from './api.js';
import { MuseError, MuseHttpError, MuseProtocolError } from './errors.js';
import { CipherState, NoiseInitiator } from './noise/crypto.js';
import { FrameAssembler, frameChunks, requestFrame, bodyChunkFrame, resetFrame, responseFrame } from './noise/wire.js';

class BodyQueue implements AsyncIterable<Buffer> {
  private chunks: Buffer[] = [];
  private size = 0;
  private ended = false;
  private error?: Error;
  private wake?: () => void;
  constructor(readonly throwIfCancelled: () => void) {}

  push(chunk: Buffer): boolean {
    if (!chunk.length || this.ended) return true;
    if (this.size + chunk.length > 4 * 1024 * 1024) return false;
    this.chunks.push(chunk);
    this.size += chunk.length;
    this.wake?.();
    return true;
  }
  end(error?: Error): void {
    this.ended = true; this.error = error;
    this.wake?.();
  }
  discard(): void {
    this.chunks = [];
    this.size = 0;
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    while (true) {
      // A remote failure follows data already received. Never turn it into a
      // clean EOF: callers must not accept a partial acknowledgement.
      this.throwIfCancelled();
      const chunk = this.chunks.shift();
      if (chunk) { this.size -= chunk.length; yield chunk; }
      else if (this.error) throw this.error;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}

// Local aggregate bound, including base64 and metadata. Large bodies use BodyChunks;
// the VM's 256 KiB limit applies to each transport message, not the whole upload.
export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_REQUEST_BYTES = 64 * 1024;
const REQUEST_CHUNK_BYTES = 16 * 1024;

interface Pending {
  queue: BodyQueue;
  status?: number;
  resolve: (status: number) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  headersTimer: ReturnType<typeof setTimeout>;
}
export interface MuseResponse {
  status: number;
  body: AsyncIterable<Buffer>;
  close(): void;
}

/** Internal multiplexed HTTP-over-Noise connection. */
export class NoiseConnection {
  private sendCipher?: CipherState;
  private receiveCipher?: CipherState;
  private readonly assembler = new FrameAssembler();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private dead = false;
  private closedByClient = false;
  private heartbeat?: ReturnType<typeof setInterval>;
  private pong = true;
  private constructor(private readonly socket: WebSocket) {}

  static connect(url: string, token: string): Promise<NoiseConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': USER_AGENT },
        handshakeTimeout: 20000, maxPayload: 4 * 1024 * 1024,
        perMessageDeflate: false, followRedirects: false,
      });
      const connection = new NoiseConnection(socket);
      const handshake = new NoiseInitiator();
      let established = false;
      const timer = setTimeout(() => fail(new MuseError('Noise handshake timed out')), 20000);
      function fail(error: Error): void {
        clearTimeout(timer);
        connection.fail(error);
        reject(error);
      }
      socket.on('error', () => fail(new MuseError('Muse WebSocket connection failed')));
      socket.on('unexpected-response', (_request, response) => {
        response.resume();
        fail(new MuseHttpError(response.statusCode ?? 0, '/v1/noise'));
      });
      socket.on('close', () => fail(new MuseError('Muse connection closed')));
      socket.on('open', () => {
        try { socket.send(handshake.message1()); } catch (error) { fail(asError(error)); }
      });
      socket.on('pong', () => { connection.pong = true; });
      socket.on('message', (raw, binary) => {
        try {
          if (!binary) throw new MuseProtocolError('Expected binary Noise message');
          const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : Buffer.concat(raw));
          if (!established) {
            handshake.receiveMessage2(data);
            const keys = handshake.finish();
            connection.sendCipher = keys.send;
            connection.receiveCipher = keys.receive;
            socket.send(keys.message);
            established = true;
            clearTimeout(timer);
            connection.heartbeat = setInterval(() => {
              if (!connection.pong) { fail(new MuseError('Muse heartbeat timed out')); return; }
              connection.pong = false;
              socket.ping();
            }, 20000);
            connection.heartbeat.unref();
            resolve(connection);
          } else connection.receive(data);
        } catch (error) { fail(asError(error)); }
      });
    });
  }

  private receive(data: Buffer): void {
    const envelope = this.assembler.decode(this.receiveCipher!.decrypt(data));
    if (!envelope) return;
    const frame = responseFrame(envelope);
    const pending = this.pending.get(frame.streamId);
    if (!pending) return; // A cancelled stream can still have in-flight frames.
    if (frame.kind === 'reset') {
      this.finish(frame.streamId, new MuseError('Muse reset the request stream'));
      return;
    }
    if (frame.kind === 'response') {
      if (pending.status !== undefined) throw new MuseProtocolError('Duplicate response headers');
      pending.status = frame.status!;
      clearTimeout(pending.headersTimer);
      pending.resolve(frame.status!);
    } else if (pending.status === undefined) throw new MuseProtocolError('Body arrived before headers');
    if (!pending.queue.push(frame.body)) {
      this.finish(frame.streamId, new MuseError('Response consumer is too slow'));
      this.reset(frame.streamId);
      return;
    }
    if (frame.end) this.finish(frame.streamId);
  }

  private finish(id: number, error?: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.cleanup();
    if (error) pending.reject(error);
    else if (pending.status === undefined) pending.reject(new MuseProtocolError('Response ended before headers'));
    pending.queue.end(error);
  }

  private async transmit(data: Buffer): Promise<void> {
    if (this.dead || !this.sendCipher || this.socket.readyState !== WebSocket.OPEN) throw new MuseError('Muse is not connected');
    if (this.socket.bufferedAmount > 4 * 1024 * 1024) throw new MuseError('Muse outbound buffer is full');
    for (const frame of frameChunks(data)) {
      // Encrypt and enqueue together: cancellation must never discard encrypted data.
      // Wait for each write so large uploads cannot flood the outbound buffer.
      try {
        if (this.dead) throw new MuseError('Muse connection is closed');
        await new Promise<void>((resolve, reject) => {
          this.socket.send(this.sendCipher!.encrypt(frame), (error) => {
            if (error) reject(new MuseError('Muse send failed'));
            else resolve();
          });
        });
      } catch (error) {
        // A failed send may have consumed a nonce; never reuse that connection.
        this.fail(asError(error));
        throw error;
      }
    }
  }

  private reset(id: number): void {
    void this.transmit(resetFrame(id)).catch((error) => this.fail(asError(error)));
  }

  private async upload(id: number, path: string, encoded: Buffer): Promise<void> {
    const chunked = encoded.length > MAX_INLINE_REQUEST_BYTES;
    await this.transmit(requestFrame(id, 'POST', path, chunked ? Buffer.alloc(0) : encoded, {
      'Content-Type': 'application/json', accept: 'application/x-ndjson',
      'x-request-id': randomUUID(), 'x-app-id': 'hatch-web',
    }, !chunked));
    if (chunked) {
      for (let offset = 0; offset < encoded.length; offset += REQUEST_CHUNK_BYTES) {
        if (!this.pending.has(id)) return; // Cancelled, rejected, or disconnected during upload.
        const part = encoded.subarray(offset, offset + REQUEST_CHUNK_BYTES);
        await this.transmit(bodyChunkFrame(id, part, offset + part.length === encoded.length));
      }
    }
  }

  async open(path: string, body: unknown, options: { signal?: AbortSignal } = {}): Promise<MuseResponse> {
    if (this.dead) throw new MuseError('Muse connection is closed');
    options.signal?.throwIfAborted();
    if (this.pending.size >= 64) throw new MuseError('Too many concurrent Muse requests');
    const encoded = Buffer.from(JSON.stringify(body));
    if (encoded.length > MAX_REQUEST_BODY_BYTES) throw new MuseError('Muse request body is too large');
    const id = this.nextId++;
    let cancelled = false;
    const queue = new BodyQueue(() => {
      // A stream can still be draining after finish() removes its abort listener.
      if (cancelled || options.signal?.aborted) throw new MuseError('Muse request cancelled');
      if (this.closedByClient) throw new MuseError('Muse connection closed by client');
    });
    const close = () => {
      cancelled = true;
      queue.discard();
      if (!this.pending.has(id)) return;
      this.finish(id, new MuseError('Muse request cancelled'));
      this.reset(id);
    };
    const status = new Promise<number>((resolve, reject) => {
      const headersTimer = setTimeout(() => {
        this.finish(id, new MuseError('Muse response headers timed out'));
        this.reset(id);
      }, 20000);
      this.pending.set(id, { queue, resolve, reject, headersTimer,
        cleanup: () => { clearTimeout(headersTimer); options.signal?.removeEventListener('abort', close); },
      });
      options.signal?.addEventListener('abort', close, { once: true });
      void this.upload(id, path, encoded).catch((error) => {
        if (!this.pending.has(id)) return;
        this.finish(id, asError(error));
        this.reset(id);
      });
    });
    return { status: await status, body: queue, close };
  }

  private fail(error: Error): void {
    if (this.dead) return;
    this.dead = true;
    clearInterval(this.heartbeat);
    for (const id of this.pending.keys()) this.finish(id, error);
    this.socket.terminate();
  }
  close(): void {
    this.closedByClient = true;
    for (const { queue } of this.pending.values()) queue.discard();
    this.fail(new MuseError('Muse connection closed by client'));
  }
}

function asError(error: unknown): Error { return error instanceof Error ? error : new MuseError('Muse protocol failed'); }
