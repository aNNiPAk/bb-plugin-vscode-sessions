import assert from 'node:assert/strict';
import test from 'node:test';
import { savedTurns, turnDeltas } from '../native-history.ts';
import { projectSavedSession } from '../lib/vscode-profile-reader.mjs';

test('unsupported saved file creation does not prevent reading the chat or later edits', () => {
  const uri = { scheme: 'file', path: '/R:/project/report.txt' };
  const data = { sessionId: 'file-creation-fixture', requests: ['first', 'second'].map(requestId => ({
    requestId, message: { text: requestId }, response: [{ kind: 'markdownContent', content: { value: 'Reply ' + requestId } }],
  })) };
  const timeline = { fileBaselines: [], operations: [
    { type: 'create', requestId: 'first', epoch: 1, uri, initialContent: '', notebookViewType: 'jupyter-notebook' },
    { type: 'create', requestId: 'second', epoch: 2, uri, initialContent: 'Saved text' },
  ] };
  const { events } = projectSavedSession(data, timeline);
  assert.deepEqual(events.filter(event => event.kind === 'agent_message_chunk').map(event => event.text), ['Reply first', 'Reply second']);
  assert.equal(events.filter(event => event.title === 'File changes not imported').length, 1);
  assert.match(events.find(event => event.kind === 'file_change').changes[0].diff, /\+Saved text/);
});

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

test('workspace symbols retain their labels and source ranges inline', () => {
  const uri = { scheme: 'file', path: '/R:/project/Calc Data.pas' };
  const location = { uri, range: { startLineNumber: 23, endLineNumber: 27 } };
  const saved = projectSavedSession({ sessionId: 'symbol-fixture', requests: [{
    requestId: 'request', message: { text: 'Show the declaration' }, response: [
      { kind: 'markdownContent', content: { value: 'See ' } },
      { kind: 'inlineReference', inlineReference: { name: 'CalcWaitDuration', kind: 7, location } },
      { kind: 'markdownContent', content: { value: ' and ' } },
      { kind: 'inlineReference', name: 'source', inlineReference: location },
      { kind: 'markdownContent', content: { value: ' or ' } },
      { kind: 'inlineReference', name: 'RemoteSymbol', inlineReference: { scheme: 'vscode-remote', path: '/home/demo.ts' } },
      { kind: 'markdownContent', content: { value: '.' } },
    ],
  }] });
  assert.equal(saved.events.length, 2);
  assert.equal(saved.events[1].text, 'See [CalcWaitDuration:23](<file:///R:/project/Calc%20Data.pas#L23-L27>) and ' +
    '[source:23](<file:///R:/project/Calc%20Data.pas#L23-L27>) or RemoteSymbol.');
});

test('long histories and oversized text blocks retain the rest of the chat', () => {
  const bigText = 'a'.repeat(500001);
  const markdown = value => ({ kind: 'markdownContent', content: { value } });
  const saved = projectSavedSession({ sessionId: 'long-fixture', requests: [
    { requestId: 'large', message: { text: bigText }, response: [
      { kind: 'toolInvocationSerialized', toolCallId: 'tool', isComplete: true, resultDetails: { output: bigText } },
      { kind: 'thinking', value: bigText },
      markdown(bigText.slice(0, 300000)), markdown(bigText.slice(300000)),
    ] },
    ...Array.from({ length: 1001 }, (_, index) => ({
      requestId: 'turn-' + index, message: { text: 'Prompt ' + index }, response: [markdown('Reply ' + index)],
    })),
  ] });
  assert.equal(savedTurns(saved.events).length, 1002);
  assert.equal(saved.events.at(-1).text, 'Reply 1000');
  for (const event of saved.events.slice(0, 4)) {
    assert.ok(event.text.length <= 500000);
    assert.match(event.text, /Text shortened during import/);
  }
});

test('saved VS Code notifications become timeline cards without changing the answer', () => {
  const saved = projectSavedSession({ sessionId: 'notification-fixture', requests: [{
    requestId: 'request', message: { text: 'Show the status' }, response: [
      { kind: 'markdownContent', content: { value: 'The result is ready.' } },
      { kind: 'systemNotification', content: { value: 'Workspace updated.\n\nFull details.' } },
      { kind: 'info', content: { value: 'Used the selected model.' } },
      { kind: 'warning', content: { value: 'Partial result.' } },
      { kind: 'warning', isError: true, content: { value: 'A resource could not load.' }, mute: { commandId: 'unused' } },
    ],
  }] });
  const items = turnDeltas(savedTurns(saved.events)[0]).filter(delta => delta.kind === 'item.close');
  assert.equal(items[0].item.text, 'The result is ready.');
  assert.deepEqual(items.slice(1).map(delta => delta.item.payload.severity), ['info', 'info', 'warning', 'error']);
  assert.ok(items.slice(1).every(delta => delta.item.kind === 'vscode-sessions/notification'));
  assert.equal(items[1].item.payload.text, 'Workspace updated.\n\nFull details.');
  assert.equal(items.at(-1).presentation.label.completed, 'VS Code error');
  assert.doesNotMatch(JSON.stringify(items), /unused/);
});
