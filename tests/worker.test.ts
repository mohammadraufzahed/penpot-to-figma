import { EventEmitter, once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { buildFixture } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

it('keeps one chunk in flight, respects pause and waits for final acknowledgement', async () => {
  const events: string[] = [];
  const worker = { onmessage: null as unknown as (e: {data: object}) => void, postMessage };
  const send = (data: object) => worker.onmessage({ data });
  const channel = new EventEmitter();
  const done = once(channel, 'done');
  function postMessage(msg: { type: string; id: number; chunk: {kind: string}; message: string }) {
    if (msg.type === 'error') return channel.emit('error', Error(msg.message));
    if (msg.type === 'ready') return send({ type: 'start', options: {} });
    if (msg.type === 'done') { events.push('done'); channel.emit('done'); }
    if (msg.type !== 'chunk') return;
    const kind = msg.chunk.kind;
    events.push(kind);
    setImmediate(() => {
      if (kind === 'layers') send({ type: 'pause' });
      events.push(`ack:${kind}`);
      send({ type: 'ack', id: msg.id });
      if (kind === 'layers') setImmediate(() => { events.push('resume'); send({ type: 'resume' }); });
    });
  }
  vi.stubGlobal('self', worker);
  // The worker registers its message handler on self at module initialization.
  await import('../src/ui/worker');
  send({ type: 'open', file: new Blob([new Uint8Array(await buildFixture())]) });
  await done;
  expect(events.slice(-6)).toEqual(['layers', 'ack:layers', 'resume', 'finish', 'ack:finish', 'done']);
});
