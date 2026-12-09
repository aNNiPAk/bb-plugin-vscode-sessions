import assert from 'node:assert/strict';
import test from 'node:test';
import { savedTurns, turnDeltas } from '../native-history.ts';
import { projectSavedSession } from '../lib/vscode-profile-reader.mjs';

test('only the final saved text block appears as an assistant message', () => {
  const turn = {
    id: 'imported-turn',
    text: 'Find and fix the issue',
    events: [
      { kind: 'agent_message_chunk', text: 'I will inspect the file.' },
      { kind: 'tool_call', title: 'Search', toolId: 'search' },
      { kind: 'agent_message_chunk', text: 'I found the affected function.' },
      { kind: 'tool_call', title: 'Edit', toolId: 'edit', status: 'completed' },
      { kind: 'agent_message_chunk', text: 'The issue is fixed.\n\nThe test passes.' },
      { kind: 'file_change', changes: [{ path: 'example.ts', kind: 'update', diff: 'example diff' }] },
    ],
  };
  const items = turnDeltas(turn).filter(delta => delta.kind === 'item.close').map(delta => delta.item);
  assert.deepEqual(items.map(item => item.type), ['reasoning', 'tool', 'reasoning', 'tool', 'agentMessage', 'fileChange']);
  assert.deepEqual(items[0].summary, ['I will inspect the file.']);
  assert.equal(items[4].text, 'The issue is fixed.\n\nThe test passes.');
  assert.equal(items[5].changes[0].diff, 'example diff');
});

test('saved thinking and progress survive profile projection and BB import', () => {
  const markdown = value => ({ kind: 'markdownContent', content: { value } });
  const saved = projectSavedSession({ sessionId: 'thinking-fixture', requests: [{
    requestId: 'request', message: { text: 'Explain the result' }, response: [
      { kind: 'thinking', value: ['Inspect ', 'the state.'] },
      { kind: 'progressMessage', content: { value: 'Checking the file.' } },
      { kind: 'toolInvocationSerialized', toolCallId: 'read', toolId: 'Read',
        isComplete: true, resultDetails: { output: 'The file was found.' } },
      markdown('First paragraph.'),
      { kind: 'thinking', value: 'Check the conclusion.' },
      markdown('Second paragraph.'),
    ],
  }] });
  assert.deepEqual(saved.events.map(event => event.kind), [
    'user_message_chunk', 'reasoning_chunk', 'progress_chunk', 'tool_call',
    'agent_message_chunk', 'reasoning_chunk', 'agent_message_chunk',
  ]);
  const items = turnDeltas(savedTurns(saved.events)[0]).filter(delta => delta.kind === 'item.close').map(delta => delta.item);
  assert.deepEqual(items.filter(item => item.type === 'reasoning').flatMap(item => item.summary),
    ['Inspect the state.', 'Checking the file.', 'Check the conclusion.']);
  assert.equal(items.find(item => item.type === 'tool').result, 'The file was found.');
  assert.deepEqual(items.filter(item => item.type === 'agentMessage').map(item => item.text),
    ['First paragraph.\n\nSecond paragraph.']);
});

test('a single reply stays visible and a tool-only turn has no synthetic reply', () => {
  const turn = { id: 'turn', text: 'Prompt' };
  const reply = turnDeltas({ ...turn, events: [{ kind: 'agent_message_chunk', text: 'Reply' }] });
  assert.equal(reply.find(delta => delta.kind === 'item.close')?.item.type, 'agentMessage');
  const tools = turnDeltas({ ...turn, events: [{ kind: 'tool_call', title: 'Search', toolId: 'search' }] });
  assert.equal(tools.find(delta => delta.kind === 'item.close')?.item.type, 'tool');
});

test('import warning reports the type and count of each unsupported block', () => {
  const saved = projectSavedSession({ sessionId: 'unsupported-fixture', requests: [{
    requestId: 'request', message: { text: 'Open the history' }, response: [
      { kind: 'futureCard', content: 'Do not include this payload' },
      { kind: 'markdownContent', content: { value: 'The available answer.' } },
      { kind: 'inlineReference', inlineReference: { scheme: 'untitled', path: '/draft' } },
      { kind: 'futureCard' },
      { kind: 'undoStop' },
      null,
    ],
  }] });
  const items = turnDeltas(savedTurns(saved.events)[0]).filter(delta => delta.kind === 'item.close').map(delta => delta.item);
  assert.equal(items.find(item => item.type === 'agentMessage').text, 'The available answer.');
  const warning = items.find(item => item.type === 'tool' && item.tool === 'Partial VS Code history');
  assert.match(warning.result, /Unsupported response parts omitted: 4\./);
  assert.match(warning.result, /- futureCard: 2/);
  assert.match(warning.result, /- inlineReference: 1/);
  assert.match(warning.result, /- \(unknown type\): 1/);
  assert.doesNotMatch(warning.result, /undoStop|Do not include this payload/);
});
