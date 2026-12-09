import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { readProfileOperation } from '../profile-service.mjs';

test('search finds saved messages and file links without requiring an importable folder', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'bb-profile-search-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const workspace = path.join(profile, 'User', 'workspaceStorage', 'a'.repeat(32));
  const saved = path.join(workspace, 'chatSessions');
  const empty = path.join(profile, 'User', 'globalStorage', 'emptyWindowChatSessions');
  await Promise.all([mkdir(saved, { recursive: true }), mkdir(empty, { recursive: true })]);
  await writeFile(path.join(workspace, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(profile).href }));
  const request = (text, response) => ({ requestId: 'request', message: { text }, response });
  await writeFile(path.join(saved, 'project.json'), JSON.stringify({
    sessionId: 'project', requests: [request('Настройка [dev]', [
      { kind: 'markdownContent', content: { value: 'Сохранил ' } },
      { kind: 'markdownContent', content: { value: 'настройки' } },
      { kind: 'inlineReference', inlineReference: { scheme: 'file', path: '/R:/project/config.ts' } },
    ])],
  }));
  await writeFile(path.join(empty, 'no-folder.json'), JSON.stringify({
    sessionId: 'no-folder', requests: [{
      ...request('Чат без папки', [{ value: 'Результат проверки' }, { kind: 'future-format' }]),
      modelState: { value: 2 },
      variableData: { variables: [{ kind: 'image', value: 'fixture-only' }] },
    }],
  }));
  await writeFile(path.join(saved, 'broken.json'), '{');
  const search = query => readProfileOperation(profile, { operation: 'search', query });
  for (const [query, excerpt] of [
    ['Настройка [DEV]', 'Настройка [dev]'],
    ['СОХРАНИЛ\n настройки', 'Сохранил настройки'],
    ['config.ts', 'config.ts'],
  ]) {
    const result = await search(query);
    assert.equal(result.total, 1);
    assert.equal(result.unreadable, 1);
    assert.ok(result.matches[0].excerpt.includes(excerpt));
  }
  assert.equal((await search('missing text')).total, 0);
  const result = await search('результат проверки');
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
  const { sessionId, cwd } = result.matches[0].session;
  assert.equal(cwd, '');
  const history = await readProfileOperation(profile, { operation: 'history', sessionId });
  assert.equal(history.events[1].text, 'Результат проверки');
  assert.match(history.events.at(-1).text, /Unsupported response parts omitted: 1/);
  await assert.rejects(readProfileOperation(profile, { operation: 'importSnapshot', sessionId }), /no saved project folder/);
  const destination = 'R:\\selected-project';
  assert.deepEqual(await readProfileOperation(profile, { operation: 'validateAssignment', sessionIds: [sessionId] }), { ok: true });
  const snapshot = await readProfileOperation(profile, { operation: 'importSnapshot', sessionId, destination });
  assert.equal(snapshot.cwd, destination);
  assert.equal(snapshot.events[0].text, 'Чат без папки\n\n[Unsupported VS Code attachments omitted: 1]');
  assert.deepEqual(snapshot.events, history.events);
  const projectSessionId = (await search('config.ts')).matches[0].session.sessionId;
  await assert.rejects(readProfileOperation(profile, { operation: 'validateAssignment', sessionIds: [projectSessionId] }), /has a saved folder/);
  const normalSnapshot = await readProfileOperation(profile, { operation: 'importSnapshot', sessionId: projectSessionId, destination });
  assert.equal(normalSnapshot.cwd, profile);
});
