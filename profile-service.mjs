import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  listWorkspaceStorages, listEmptyWindowStorage, listSavedSessionIds,
  readSavedSession, readSavedSessionIndex, readSavedEditingTimeline, projectSavedSession, savedSearchTexts,
} from './lib/vscode-profile-reader.mjs';

const sessionUri = id => 'vscode-chat-session://local/' + Buffer.from(id, 'utf8').toString('base64url');

async function enumerateSaved(profileDir) {
  const records = [];
  const seen = new Set();
  const groups = [...await listWorkspaceStorages(profileDir), ...await listEmptyWindowStorage(profileDir)];
  for (const group of groups) {
    const index = await readSavedSessionIndex(group.storage);
    for (const id of await listSavedSessionIds(group.storage, group.sessionDirectory)) {
      const sessionId = sessionUri(id);
      if (seen.has(sessionId)) throw Error('The same VS Code session appears in more than one workspace: ' + sessionId);
      seen.add(sessionId);
      records.push({ id, storage: group.storage, sessionDirectory: group.sessionDirectory,
        workspace: group.workspace, workspaceFile: group.workspaceFile === true,
        emptyWindow: group.emptyWindow === true, sessionId, metadata: index?.[id] });
    }
  }
  return records.sort((a, b) => (a.workspace ?? '').localeCompare(b.workspace ?? '') || a.sessionId.localeCompare(b.sessionId));
}

async function loadRecord(record, allowMissingFolder = false) {
  const data = await readSavedSession(record.storage, record.id, record.sessionDirectory);
  let cwd = record.workspace;
  if (!data.workingDirectory && (record.emptyWindow || record.workspaceFile)) {
    if (!allowMissingFolder) throw Error(record.emptyWindow
      ? 'An empty-window session has no saved project folder'
      : 'A multi-folder workspace session has no saved working folder');
    cwd = '';
  }
  if (data.workingDirectory) {
    if (typeof data.workingDirectory !== 'string') throw Error('Unsupported chat working directory');
    try { cwd = fileURLToPath(data.workingDirectory); } catch { throw Error('Unsupported chat working directory'); }
  }
  const first = data.requests.find(item => typeof item.message?.text === 'string')?.message.text?.trim();
  const title = (typeof record.metadata?.title === 'string' && record.metadata.title.trim()) ||
    (typeof data.customTitle === 'string' && data.customTitle.trim()) || first?.split(/\r?\n/, 1)[0].slice(0, 160) || 'VS Code chat';
  const updated = record.metadata?.lastMessageDate ?? data.requests.at(-1)?.responseTimestamp ?? data.requests.at(-1)?.timestamp ?? data.creationDate;
  const safeDate = value => typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : undefined;
  const latestRequest = data.requests.at(-1);
  const responseState = latestRequest?.modelState?.value;
  const active = !Array.isArray(latestRequest?.response) || responseState === 0 || responseState === 4;
  return { ...record, data, cwd, title: title.slice(0, 512), updatedAt: safeDate(updated),
    createdAt: safeDate(data.creationDate), modelId: latestRequest?.modelId, active, responseState };
}

function sessionSummary({ cwd, sessionId, title, updatedAt, createdAt, modelId, active, responseState }) {
  return {
    cwd, sessionId, title, updatedAt: updatedAt ?? null,
    _meta: {
      active,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(typeof modelId === 'string' ? { modelId } : {}),
      ...(typeof responseState === 'number' && Number.isFinite(responseState) ? { responseState } : {}),
    },
  };
}

function findExcerpt(data, query) {
  for (const text of savedSearchTexts(data)) {
    const compact = text.replace(/\s+/gu, ' ').trim();
    const match = query.exec(compact);
    if (!match) continue;
    const start = Math.max(0, match.index - 60);
    const end = Math.min(compact.length, match.index + match[0].length + 100);
    return (start ? '…' : '') + compact.slice(start, end) + (end < compact.length ? '…' : '');
  }
}

export function profileErrorCode(error) {
  const message = String(error?.message ?? error ?? '');
  return /changed during reading|Incomplete journal|not saved yet/i.test(message) ? 'PROFILE_BUSY'
    : /unsupported attachment/i.test(message) ? 'UNSUPPORTED_ATTACHMENT'
      : /file changes|file operation|file baseline|saved edit|editing timeline|editing session/i.test(message) ? 'UNSUPPORTED_EDITS'
        : /same VS Code session appears/i.test(message) ? 'DUPLICATE_SESSION'
          : /unsupported data|failed or cancelled response|too large to import|too many events/i.test(message) ? 'UNSUPPORTED_HISTORY' : 'PROFILE_READ_FAILED';
}

export async function readProfileOperation(profileDir, request) {
  if (!profileDir || !path.isAbsolute(profileDir)) throw Error('A VS Code user data directory is required');
  if (!['list', 'search', 'history', 'importSnapshot', 'locate', 'validateAssignment'].includes(request.operation)) throw Error('Unsupported profile operation');
  const records = await enumerateSaved(profileDir);
  if (request.operation === 'validateAssignment') {
    const byId = new Map(records.map(record => [record.sessionId, record]));
    for (const id of request.sessionIds) {
      const record = byId.get(id);
      if (!record || (await loadRecord(record, true)).cwd) throw Error('Selected chat has a saved folder or no longer exists');
    }
    return { ok: true };
  }
  if (request.operation === 'search') {
    const query = typeof request.query === 'string' ? request.query.trim().replace(/\s+/gu, ' ') : '';
    if (!query || query.length > 200) throw Error('Invalid search query');
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const matches = [];
    let total = 0;
    let unreadable = 0;
    for (const item of records) {
      try {
        const record = await loadRecord(item, true);
        const excerpt = findExcerpt(record.data, pattern);
        if (!excerpt) continue;
        total++;
        matches.push({ session: sessionSummary(record), excerpt });
        matches.sort((a, b) => (b.session.updatedAt ?? '').localeCompare(a.session.updatedAt ?? ''));
        if (matches.length > 50) matches.pop();
      } catch {
        unreadable++;
      }
    }
    return { matches, total, unreadable };
  }
  if (request.operation === 'list') {
    const fingerprint = createHash('sha256').update(JSON.stringify(records.map(item => [item.storage, item.sessionId]))).digest('hex');
    let offset = 0;
    if (request.cursor !== undefined) {
      if (typeof request.cursor !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(request.cursor)) throw Error('Invalid cursor');
      let parsed;
      try { parsed = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8')); } catch { throw Error('Invalid cursor'); }
      if (parsed?.version !== 1 || parsed.fingerprint !== fingerprint || !Number.isSafeInteger(parsed.offset) ||
          parsed.offset < 0 || parsed.offset % 50 !== 0 || parsed.offset >= records.length) throw Error('Saved catalog changed; refresh the list');
      offset = parsed.offset;
    }
    const page = [];
    const problems = [];
    for (const item of records.slice(offset, offset + 50)) {
      try { page.push(await loadRecord(item, true)); }
      catch (error) {
        const message = /empty-window session has no saved project folder/i.test(String(error?.message))
          ? 'This chat has no saved project folder, so it cannot be grouped into a BB project.'
          : 'Saved session is unavailable or its working folder is ambiguous.';
        problems.push({ sessionId: item.sessionId, message });
      }
    }
    return { sessions: page.map(sessionSummary), problems, nextCursor: offset + 50 < records.length ? Buffer.from(JSON.stringify({
      version: 1, offset: offset + 50, fingerprint,
    })).toString('base64url') : null };
  }

  if (!/^vscode-chat-session:\/\/local\/[a-zA-Z0-9_-]+$/.test(request.sessionId ?? '')) throw Error('Invalid session ID');
  const match = records.find(item => item.sessionId === request.sessionId);
  if (!match) throw Error('Saved session not found');
  const record = await loadRecord(match, request.operation === 'history' ||
    (request.operation === 'importSnapshot' && !!request.destination));
  if (request.operation === 'locate') return { cwd: record.cwd };
  const timeline = record.emptyWindow ? undefined : await readSavedEditingTimeline(record.storage, record.id);
  const after = await readSavedSession(record.storage, record.id, record.sessionDirectory);
  const timelineAfter = record.emptyWindow ? undefined : await readSavedEditingTimeline(record.storage, record.id);
  if (JSON.stringify(record.data) !== JSON.stringify(after) || JSON.stringify(timeline) !== JSON.stringify(timelineAfter)) {
    throw Error('Saved session changed during reading; retry');
  }
  const snapshot = projectSavedSession(record.data, timeline, { workspaceDir: record.cwd });
  if (snapshot.unsupported.length) throw Error('Saved session contains unsupported data: ' + snapshot.unsupported.join(', '));
  if (request.operation === 'history') return { events: snapshot.events, pending: snapshot.pending };
  return { events: snapshot.events, pending: snapshot.pending, cwd: record.cwd || request.destination, title: record.title };
}
