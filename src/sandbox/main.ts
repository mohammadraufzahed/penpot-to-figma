import type { SandboxToUIMessage, UIToSandboxMessage } from '../shared/messages';
import { ImportSession } from './importer';

figma.showUI(__html__, { width: 440, height: 660, themeColors: true });

let active: ImportSession | undefined;
let busy = false;
let next = 0;

figma.ui.onmessage = async (msg: (UIToSandboxMessage | { type: 'ping' }) & { session: string }) => {
  const { session } = msg;
  function post(message: SandboxToUIMessage | { type: 'ready' }) { figma.ui.postMessage({ ...message, session }); }
  if (msg.type === 'ping') { post({ type: 'ready' }); return; }
  if (msg.type !== 'chunk') {
    active?.control(msg.type);
    if (msg.type === 'cancel' && !busy) {
      if (active) post(active.result());
      else post({ type: 'error', message: 'Import cancelled' });
      active = undefined;
    }
    return;
  }
  const { chunk, id } = msg;
  if (busy) {
    active?.control('cancel');
    return; // Only the in-flight handler may send the terminal response.
  }
  if (active && (id !== next || chunk.kind === 'start')) {
    active?.control('cancel');
    active = undefined;
    post({ type: 'error', message: 'Out-of-order import packet; reopen the same source to recover.' });
    return;
  }
  busy = true;
  try {
    if (chunk.kind === 'start') active = new ImportSession(chunk, progress => post({ type: 'progress', progress }));
    else if (!active) throw new Error('Import session not started');
    else await active.consume(chunk);
    next = id + 1;
    if (active.cancelled || chunk.kind === 'finish') {
      post(active.result());
      active = undefined;
    } else post({ type: 'ack', id, progress: active.progress() });
  } catch (err) {
    if (active?.cancelled) post(active.result());
    else post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    active = undefined;
  } finally { busy = false; }
};
