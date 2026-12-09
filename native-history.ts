import { createHash, randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';
import type { PluginServerBridgeHost } from '@get-bb/plugin-sdk';
import type { SessionEvent } from './contract.js';

export const providerId = 'vscode-local-sessions';
export const modelId = 'vscode-local';
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export type Delta = Parameters<PluginServerBridgeHost['emit']>[1][number];
export type SavedTurn = { id: string; text: string; events: SessionEvent[] };

export function savedTurns(events: SessionEvent[]) {
  const turns: SavedTurn[] = [];
  for (const event of events) {
    if (event.kind === 'user_message_chunk') {
      if (!event.id) throw new Error('Saved VS Code message has no stable ID.');
      turns.push({ id: 'vscode-' + hash(event.id), text: event.text || '', events: [] });
    } else {
      turns.at(-1)?.events.push(event);
    }
  }
  return turns;
}

function items(turn: SavedTurn) {
  const result = [];
  const lastText = turn.events.findLastIndex(event => event.kind === 'agent_message_chunk' && event.text?.trim());
  const tools = new Map<string, { tool: string; status: string | null; output?: string }>();
  const finalText = [];
  let lastTool = -1;
  for (const [index, event] of turn.events.entries()) {
    if ((event.kind === 'tool_call' || event.kind === 'tool_call_update') && event.toolId) {
      const previous = tools.get(event.toolId);
      if (!previous && index < lastText) lastTool = index;
      tools.set(event.toolId, { tool: event.title || previous?.tool || 'VS Code tool',
        status: event.status ?? previous?.status ?? null, output: event.text ?? previous?.output });
    }
  }
  const emitted = new Set<string>();
  for (const [index, event] of turn.events.entries()) {
    const id = 'vs-item-' + hash(turn.id + ':' + index);
    if (event.kind === 'agent_message_chunk' && event.text?.trim()) {
      if (index < lastTool) result.push({ type: 'reasoning' as const, id, summary: [event.text], content: [] });
      else {
        finalText.push(event.text);
        if (index === lastText) result.push({ type: 'agentMessage' as const, id, text: finalText.join('\n\n') });
      }
    } else if ((event.kind === 'reasoning_chunk' || event.kind === 'progress_chunk') && event.text?.trim()) {
      result.push({ type: 'reasoning' as const, id, summary: [event.text], content: [] });
    } else if (event.kind === 'notification' && event.text?.trim()) {
      result.push({ type: 'extension' as const, id, kind: 'vscode-sessions/notification' as const,
        payload: { text: event.text, severity: event.severity ?? 'info' } });
    } else if (event.kind === 'file_change' && event.changes?.length) {
      result.push({ type: 'fileChange' as const, id, changes: event.changes });
    } else if (event.toolId && tools.has(event.toolId) && !emitted.has(event.toolId)) {
      emitted.add(event.toolId);
      const tool = tools.get(event.toolId)!;
      const output = tool.output ?? tool.status;
      result.push({ type: 'tool' as const, id, tool: tool.tool, ...(output ? { result: output } : {}) });
    }
  }
  return result;
}

export function turnDeltas(turn: SavedTurn, clientRequestId?: Extract<Delta, { kind: 'input.accepted' }>['clientRequestId']): Delta[] {
  const deltas: Delta[] = [{ kind: 'turn.open' }];
  if (clientRequestId) deltas.push({ kind: 'input.accepted', clientRequestId });
  else if (turn.text) deltas.push({ kind: 'input.provider', text: turn.text });
  for (const { id, ...item } of items(turn)) {
    if (item.type === 'extension') {
      const { severity, text } = item.payload;
      const label = severity === 'error' ? 'VS Code error' : severity === 'warning' ? 'VS Code warning' : 'VS Code notification';
      deltas.push({ kind: 'item.close', key: { providerItemId: id }, status: 'completed', item,
        presentation: { label: { pending: label, completed: label },
          icon: { glyph: severity === 'info' ? 'Info' : 'TriangleAlert' }, detail: text.slice(0, 280) } });
    } else {
      deltas.push({ kind: 'item.close', key: { providerItemId: id }, status: 'completed', item });
    }
  }
  deltas.push({ kind: 'turn.boundary', providerCheckpointId: turn.id, status: 'completed' });
  return deltas;
}

export function historyArchive(args: {
  threadId: string; sessionId: string; title: string; projectId: string; projectName: string;
}) {
  const { threadId, sessionId, title, projectId, projectName } = args;
  const now = Date.now();
  const rows: unknown[] = [];
  let sequence = 0;
  function event(type: string, data: object) {
    rows.push({ kind: 'event', id: randomUUID(), threadId, createdAt: now, environmentId: null, providerThreadId: sessionId,
      sequence: ++sequence, type, scopeKind: 'thread', turnId: null, itemId: null, itemKind: null, parentToolCallId: null, data });
  }
  rows.push({ kind: 'row', table: 'threads', values: {
    id: threadId, project_id: projectId, provider_id: providerId, title, status: 'idle',
    status_changed_at: now, latest_attention_at: now, created_at: now, updated_at: now,
  } });
  event('thread/started', {});
  event('thread/identity', { providerThreadId: sessionId });
  const line = (value: unknown) => JSON.stringify(value) + '\n';
  const header = zlib.zstdCompressSync(Buffer.from(line({
    kind: 'header', format: 'bb.thread', formatVersion: 1, archivedAt: null, createdAt: now, exportedAt: now,
    projectId, projectName, providerId, threadId, title,
  })));
  const raw = Buffer.from(rows.map(line).join(''));
  const body = zlib.zstdCompressSync(raw);
  const index = Buffer.from(JSON.stringify({
    formatVersion: 1, frames: [{ compressedBytes: body.length, firstSequence: 1, lastSequence: sequence,
      offset: header.length, rawBytes: raw.length, rows: sequence, sha256: hash(body) }],
    headerBytes: header.length, lastSequence: sequence, rawBytes: raw.length, rows: sequence, threadId,
  }));
  const trailer = Buffer.alloc(12);
  trailer.writeUInt32LE(index.length);
  trailer.write('BBHSEEK1', 4);
  const frame = Buffer.alloc(8);
  frame.writeUInt32LE(0x184d2a5e);
  frame.writeUInt32LE(index.length + trailer.length, 4);
  return Buffer.concat([header, body, frame, index, trailer]);
}
