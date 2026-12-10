import { readdir, readFile, stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMutationLog } from './vscode-profile-log.mjs';
import { reconstructRequestEdits, reconstructCompletedInsertion } from './vscode-profile-edits.mjs';
import { createTwoFilesPatch } from './vendor/jsdiff.mjs';

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_IMPORTED_TEXT = 500000;
const safeId = /^[a-zA-Z0-9_-]{1,256}$/;
const comparable = p => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();

async function readStable(file, maxBytes = MAX_SESSION_BYTES) {
  const before = await stat(file);
  if (!before.isFile()) throw Error('Profile path is not a file');
  if (before.size > maxBytes) throw Error(`Saved profile file exceeds the ${maxBytes / (1024 * 1024)} MiB read limit (${before.size} bytes).`);
  const content = await readFile(file, 'utf8');
  const after = await stat(file);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    throw Error('Profile file changed during reading; retry');
  }
  return content;
}

export async function listWorkspaceStorages(userDataDir) {
  const root = path.join(await realpath(userDataDir), 'User', 'workspaceStorage');
  const candidates = [];
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{32}$/i.test(entry.name)) continue;
    const folder = path.join(root, entry.name);
    let metadata;
    try { metadata = JSON.parse(await readStable(path.join(folder, 'workspace.json'), 64 * 1024)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const rawLocation = typeof metadata.folder === 'string' ? metadata.folder : metadata.workspace;
    if (typeof rawLocation !== 'string') continue;
    let value;
    try { value = fileURLToPath(rawLocation); } catch { continue; }
    candidates.push({ storage: folder, workspace: value, ...(metadata.folder ? {} : { workspaceFile: true }) });
  }
  return candidates.sort((a, b) => a.workspace.localeCompare(b.workspace));
}

export async function listEmptyWindowStorage(userDataDir) {
  const user = path.join(await realpath(userDataDir), 'User');
  const storage = path.join(user, 'globalStorage');
  const sessionDirectory = path.join(storage, 'emptyWindowChatSessions');
  try { await stat(sessionDirectory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return [{ storage, sessionDirectory, workspaceFile: false, emptyWindow: true }];
}

export async function findWorkspaceStorage(userDataDir, workspaceDir) {
  const target = comparable(await realpath(workspaceDir));
  const candidates = (await listWorkspaceStorages(userDataDir)).filter(item => comparable(item.workspace) === target);
  if (candidates.length !== 1) throw Error(`Expected exactly one matching workspace storage; found ${candidates.length}`);
  return candidates[0].storage;
}

export async function readSavedSession(workspaceStorage, id, sessionDirectory = path.join(workspaceStorage, 'chatSessions')) {
  if (!safeId.test(id)) throw Error('Invalid session ID');
  let data;
  try { data = readMutationLog(await readStable(path.join(sessionDirectory, id + '.jsonl'))); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    data = JSON.parse(await readStable(path.join(sessionDirectory, id + '.json')));
  }
  if (!data || typeof data !== 'object' || data.sessionId !== id || !Array.isArray(data.requests)) {
    throw Error('Invalid saved VS Code session');
  }
  return data;
}

export async function readSavedEditingTimeline(workspaceStorage, id) {
  if (!safeId.test(id)) throw Error('Invalid session ID');
  const file = path.join(workspaceStorage, 'chatEditingSessions', id, 'state.json');
  let state;
  try { state = JSON.parse(await readStable(file)); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (![1, 2].includes(state.version)) {
    throw Error('Unsupported VS Code editing session format');
  }
  if (!state.timeline) return undefined;
  if (!Array.isArray(state.timeline.operations) || !Array.isArray(state.timeline.fileBaselines)) throw Error('Invalid VS Code editing timeline');
  return state.timeline;
}

export async function listSavedSessionIds(workspaceStorage, sessionDirectory = path.join(workspaceStorage, 'chatSessions')) {
  const root = sessionDirectory;
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return [...new Set(entries.filter(e => e.isFile() && /\.(?:json|jsonl)$/.test(e.name))
    .map(e => e.name.replace(/\.(?:json|jsonl)$/, '')).filter(id => safeId.test(id)))].sort();
}

export async function readSavedSessionIndex(workspaceStorage) {
  const file = path.join(workspaceStorage, 'state.vscdb');
  try { await stat(file); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('chat.ChatSessionStore.index');
    if (!row) return undefined;
    if (typeof row.value !== 'string' || row.value.length > MAX_SESSION_BYTES) throw Error('Invalid saved chat index');
    const index = JSON.parse(row.value);
    if (index?.version !== 1 || !index.entries || typeof index.entries !== 'object' || Array.isArray(index.entries)) {
      throw Error('Unsupported saved chat index');
    }
    return index.entries;
  } finally { db.close(); }
}

function inlineReference(part) {
  const ref = part.inlineReference;
  const location = ref?.location ?? ref;
  const uri = location?.uri ?? location;
  const range = location?.range;
  const name = [part.name, ref?.name].find(value => typeof value === 'string' && value.trim());
  if (!uri || typeof uri.path !== 'string') return null;
  const escapeLabel = value => value.replace(/[\r\n\t]/g, ' ').replace(/[\\\[\]<>*_~\x60]/g, '\\$&');
  if (uri.scheme !== 'file' || uri.authority || !/^\/[a-zA-Z]:\//.test(uri.path)) {
    // Keep an explicit reference name where the URI does not identify a local Windows file.
    return name ? escapeLabel(name) : null;
  }
  const segments = uri.path.split('/');
  const label = escapeLabel(name || segments.at(-1) || 'file');
  const start = range?.startLineNumber;
  const end = range?.endLineNumber;
  const line = Number.isSafeInteger(start) && start > 0
    ? `#L${start}${Number.isSafeInteger(end) && end > start ? `-L${end}` : ''}` : '';
  const href = 'file://' + segments.map((s, i) => i === 1 ? s : encodeURIComponent(s)
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/') + line;
  return `[${label}${line ? ':' + start : ''}](<${href}>)`;
}

function savedResponseText(part) {
  const kind = part?.kind;
  if (!kind && typeof part?.value === 'string') return part.value;
  if (['markdownContent', 'markdownVuln', 'info', 'warning'].includes(kind)) return part.content?.value;
  if (kind === 'inlineReference') return inlineReference(part);
}

export function* savedSearchTexts(data) {
  for (const request of data.requests) {
    if (typeof request?.message?.text === 'string') yield request.message.text;
    for (const variable of request?.variableData?.variables ?? []) {
      if (variable?.kind !== 'file' && (variable?.kind !== 'implicit' || variable.enabled === false)) continue;
      const link = inlineReference({ inlineReference: variable.value ?? variable.uri });
      if (link) yield link;
    }
    let reply = '';
    for (const part of Array.isArray(request?.response) ? request.response : []) {
      const text = savedResponseText(part);
      if (typeof text === 'string') reply += text;
      else if (reply) {
        yield reply;
        reply = '';
      }
    }
    if (reply) yield reply;
  }
}

function limitImportedText(text) {
  if (text.length <= MAX_IMPORTED_TEXT) return text;
  const marker = '\n\n[Text shortened during import. The complete text is in VS Code.]';
  return text.slice(0, MAX_IMPORTED_TEXT - marker.length).replace(/[\uD800-\uDBFF]$/u, '') + marker;
}

/** Convert the persisted response without silently discarding file edits. */
export function projectSavedSession(data, timeline, options = {}) {
  if (!data || !Array.isArray(data.requests) || !safeId.test(data.sessionId ?? '')) throw Error('Invalid session');
  if (timeline) {
    const requestIds = new Set(data.requests.map(request => request.requestId));
    if (timeline.operations.some(operation => !requestIds.has(operation.requestId))) {
      throw Error('Editing timeline refers to a request that is not saved yet');
    }
  }
  const events = [];
  let pending = false;
  for (const request of data.requests) {
    if (typeof request.requestId !== 'string' || typeof request.message?.text !== 'string') throw Error('Invalid saved request');
    const attachments = [];
    let skippedAttachments = 0;
    for (const variable of request.variableData?.variables ?? []) {
      if (variable?.kind === 'file' || (variable?.kind === 'implicit' && variable.enabled !== false && variable.value)) {
        const link = inlineReference({ inlineReference: variable.value?.uri ? variable.value : (variable.value ?? variable.uri) });
        if (link) attachments.push(link); else skippedAttachments++;
      } else if (variable?.kind === 'tool' || variable?.kind === 'toolset' || (variable?.kind === 'implicit' && (!variable.value || variable.enabled === false))) {
        continue;
      } else skippedAttachments++;
    }
    const userText = request.message.text + (attachments.length ? '\n\nFiles: ' + attachments.join(', ') : '') +
      (skippedAttachments ? '\n\n[Unsupported VS Code attachments omitted: ' + skippedAttachments + ']' : '');
    events.push({ kind: 'user_message_chunk', text: limitImportedText(userText), id: request.requestId + ':user' });
    const responseStart = events.length;
    const state = request.modelState?.value;
    pending ||= !Array.isArray(request.response) || state === 0 || state === 4;
    const incompleteResponse = typeof state === 'number' && ![0, 1, 4].includes(state);
    const skippedParts = new Map();
    const skipPart = kind => {
      const label = typeof kind === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(kind)
        ? kind : '(unknown type)';
      skippedParts.set(label, (skippedParts.get(label) ?? 0) + 1);
    };
    let sawFileChange = false;
    for (const [index, part] of (request.response ?? []).entries()) {
      const kind = part?.kind;
      let text;
      if ((!kind && typeof part?.value === 'string') || ['markdownContent', 'markdownVuln'].includes(kind)) text = savedResponseText(part);
      else if (['systemNotification', 'info', 'warning'].includes(kind)) {
        const content = part.content?.value;
        if (typeof content !== 'string') { skipPart(kind); continue; }
        if (content.trim()) {
          events.push({
            kind: 'notification', text: limitImportedText(content),
            severity: kind === 'warning' ? (part.isError ? 'error' : 'warning') : 'info',
            id: (request.responseId ?? request.requestId) + ':notification:' + index,
          });
        }
        continue;
      }
      else if (kind === 'inlineReference') {
        text = inlineReference(part);
        if (text === null) { skipPart(kind); continue; }
      } else if (kind === 'toolInvocationSerialized') {
        const toolId = part.toolCallId;
        if (typeof toolId !== 'string' || !toolId) throw Error('Saved tool call has no ID');
        const denied = part.isConfirmed === false || (typeof part.isConfirmed === 'object' &&
          part.isConfirmed !== null && [0, 5].includes(part.isConfirmed.type));
        const output = !denied && part.isComplete && typeof part.resultDetails?.output === 'string'
          ? part.resultDetails.output : undefined;
        events.push({ kind: 'tool_call', toolId, title: part.toolId || 'VS Code tool',
          status: denied || part.resultError ? 'failed' : part.isComplete ? 'completed' : 'pending',
          ...(output === undefined ? {} : { text: limitImportedText(output) }),
          id: request.requestId + ':tool:' + toolId });
        continue;
      } else if (['textEditGroup', 'notebookEditGroup', 'workspaceEdit', 'externalEdit', 'multiDiffData'].includes(kind)) {
        sawFileChange = true;
        continue;
      } else if (kind === 'thinking' || kind === 'progressMessage') {
        const value = kind === 'thinking' ? part.value : part.content?.value;
        const detail = Array.isArray(value) ? value.filter(entry => typeof entry === 'string').join('') : value;
        if (typeof detail === 'string' && detail.trim()) {
          events.push({ kind: kind === 'thinking' ? 'reasoning_chunk' : 'progress_chunk', text: limitImportedText(detail),
            id: (request.responseId ?? request.requestId) + ':' + kind + ':' + index });
        }
        continue;
      } else if (['mcpServersStarting', 'undoStop', 'codeblockUri'].includes(kind)) continue;
      else { skipPart(kind); continue; }
      if (typeof text !== 'string' || !text) continue;
      const previous = events.at(-1);
      if (previous?.kind === 'agent_message_chunk') previous.text += text;
      else events.push({ kind: 'agent_message_chunk', text, id: (request.responseId ?? request.requestId) + ':assistant:' + index });
    }
    for (let index = responseStart; index < events.length; index++) {
      const event = events[index];
      if (event.kind === 'agent_message_chunk') event.text = limitImportedText(event.text);
    }
    if (incompleteResponse || skippedParts.size) {
      const notes = [];
      if (incompleteResponse) notes.push('VS Code saved a failed, cancelled or unrecognized response state.');
      if (skippedParts.size) {
        const total = [...skippedParts.values()].reduce((sum, count) => sum + count, 0);
        const types = [...skippedParts].sort(([left], [right]) => left.localeCompare(right));
        notes.push('Unsupported response parts omitted: ' + total + '.\n' +
          types.map(([kind, count]) => `- ${kind}: ${count}`).join('\n'));
      }
      const id = request.requestId + ':history-warning';
      events.push({ kind: 'tool_call', toolId: id, title: 'Partial VS Code history', status: 'failed',
        text: notes.join(' '), id });
    }
    if (timeline || sawFileChange) {
      let edits = [];
      let timelineFailed = false;
      try {
        if (timeline) edits = reconstructRequestEdits(timeline, request.requestId);
      } catch {
        timelineFailed = true;
      }
      if (!timelineFailed && sawFileChange && edits.length === 0 && typeof options.workspaceDir === 'string') {
        for (const part of (request.response ?? []).filter(part => part?.kind === 'textEditGroup')) {
          try {
            const edit = reconstructCompletedInsertion(part, options.workspaceDir);
            if (edit) edits.push(edit);
          } catch {
            timelineFailed = true;
          }
        }
      }
      if (timelineFailed || (sawFileChange && edits.length === 0)) {
        // The source file may have been deleted or moved after VS Code saved
        // the edit. Keep the chat importable, but make the missing diff visible.
        events.push({ kind: 'tool_call', toolId: request.requestId + ':file-change-warning', title: 'File changes not imported',
          status: 'failed', text: timelineFailed
            ? 'Some file changes for this turn could not be reconstructed safely from the saved editing history.'
            : 'VS Code recorded a file change, but the diff could not be reconstructed from the saved profile and current workspace.',
          id: request.requestId + ':file-change-warning' });
      }
      let omittedDiffs = 0;
      for (const [index, edit] of edits.entries()) {
        if (edit.before.length + edit.after.length > MAX_IMPORTED_TEXT) {
          omittedDiffs++;
          continue;
        }
        const filename = edit.uri.path.slice(1);
        const diff = createTwoFilesPatch(filename, filename, edit.before, edit.after, '', '', { timeout: 1000 });
        if (typeof diff !== 'string' || diff.length > MAX_IMPORTED_TEXT) {
          omittedDiffs++;
          continue;
        }
        events.push({ kind: 'file_change', id: request.requestId + ':file:' + index,
          changes: [{ path: filename, kind: edit.kind, diff }] });
      }
      if (omittedDiffs) {
        const id = request.requestId + ':large-file-changes';
        events.push({ kind: 'tool_call', toolId: id, title: 'File changes not imported', status: 'failed',
          text: `Skipped ${omittedDiffs} file diff(s) that exceeded the import size or reconstruction time limit.`, id });
      }
    }
  }
  return { events, pending };
}
