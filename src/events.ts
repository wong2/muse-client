import { object, requiredString } from './api.js';
import { MuseProtocolError } from './errors.js';

export interface ChatEvent {
  type: 'event';
  event: string;
  seq?: number;
  payload: Record<string, unknown>;
  /** Original event, including additional server fields. */
  raw: Record<string, unknown>;
}

/** A single buffered chunk can contain multiple events. Stop even between those events on explicit cancellation. */
type ChatBody = AsyncIterable<Buffer> & { throwIfCancelled?(): void };

/** Internal NDJSON decoder: preserves split UTF-8 characters and ignores replayed sequences. */
export async function* decodeChatEvents(body: ChatBody): AsyncGenerator<ChatEvent> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  // Chat rows and live deltas have independent sequences. An assistant row can
  // also arrive after a newer user row, so each role needs its own cursor.
  const sequences = { 'message.user': 0, 'message.assistant': 0, live: 0 };
  function parse(line: string): ChatEvent | undefined {
    if (Buffer.byteLength(line) > 1024 * 1024) throw new MuseProtocolError('Chat event exceeds size limit');
    if (!line.trim()) return;
    const raw = object(JSON.parse(line));
    if (raw.type !== 'event') return;
    const event = requiredString(raw.event, 'event name');
    if (typeof raw.seq === 'number' && raw.seq > 0) {
      const stream = event === 'message.user' || event === 'message.assistant' ? event : 'live';
      if (raw.seq <= sequences[stream]) return;
      sequences[stream] = raw.seq;
    }
    return { type: 'event', event,
      seq: typeof raw.seq === 'number' ? raw.seq : undefined, payload: object(raw.payload ?? {}), raw };
  }
  for await (const chunk of body) {
    // Decode one line at a time so malformed UTF-8 cannot hide earlier valid lines.
    let start = 0;
    let end: number;
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      body.throwIfCancelled?.();
      const event = parse(buffer + decoder.decode(chunk.subarray(start, end)));
      buffer = '';
      start = end + 1;
      if (event) yield event;
    }
    body.throwIfCancelled?.();
    buffer += decoder.decode(chunk.subarray(start), { stream: true });
    if (Buffer.byteLength(buffer) > 1024 * 1024) throw new MuseProtocolError('Chat event exceeds size limit');
  }
  // Only a clean end can delimit a final line without a newline.
  body.throwIfCancelled?.();
  buffer += decoder.decode();
  const last = parse(buffer);
  if (last) yield last;
}
