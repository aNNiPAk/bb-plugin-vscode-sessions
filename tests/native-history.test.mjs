import assert from 'node:assert/strict';
import test from 'node:test';
import { turnDeltas } from '../native-history.ts';

test('only the final saved text block appears as an assistant message', () => {
  const turn = {
    id: 'imported-turn',
    text: 'Find and fix the issue',
    events: [
      { kind: 'agent_message_chunk', text: 'I will inspect the file.' },
      { kind: 'tool_call', title: 'Search', toolId: 'search' },
      { kind: 'agent_message_chunk', text: 'I found the affected function.' },
      { kind: 'tool_call_update', toolId: 'search', status: 'completed' },
      { kind: 'agent_message_chunk', text: 'The issue is fixed.\n\nThe test passes.' },
      { kind: 'file_change', changes: [{ path: 'example.ts', kind: 'update', diff: 'example diff' }] },
    ],
  };
  const items = turnDeltas(turn).filter(delta => delta.kind === 'item.close').map(delta => delta.item);
  assert.deepEqual(items.map(item => item.type), ['reasoning', 'tool', 'reasoning', 'agentMessage', 'fileChange']);
  assert.deepEqual(items[0].summary, ['I will inspect the file.']);
  assert.equal(items[3].text, 'The issue is fixed.\n\nThe test passes.');
  assert.equal(items[4].changes[0].diff, 'example diff');
});

test('a single reply stays visible and a tool-only turn has no synthetic reply', () => {
  const turn = { id: 'turn', text: 'Prompt' };
  const reply = turnDeltas({ ...turn, events: [{ kind: 'agent_message_chunk', text: 'Reply' }] });
  assert.equal(reply.find(delta => delta.kind === 'item.close')?.item.type, 'agentMessage');
  const tools = turnDeltas({ ...turn, events: [{ kind: 'tool_call', title: 'Search', toolId: 'search' }] });
  assert.equal(tools.find(delta => delta.kind === 'item.close')?.item.type, 'tool');
});
