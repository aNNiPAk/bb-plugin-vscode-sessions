import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

// Reconstruct text snapshots from saved per-request baselines and edit operations.
// Unsupported operation types fail closed so an import cannot silently lose edits.
function uriKey(uri) {
  if (!uri || uri.scheme !== 'file' || uri.authority || typeof uri.path !== 'string' || !/^\/[a-zA-Z]:\//.test(uri.path)) {
    throw Error('Only local Windows file edits are supported');
  }
  return uri.path.toLowerCase();
}

function applyTextEdits(content, edits) {
  if (!Array.isArray(edits)) throw Error('Invalid saved text edits');
  const lines = content.split(/\r\n|\r|\n/);
  const starts = [0];
  for (const match of content.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
  function offset(line, column) {
    if (!Number.isSafeInteger(line) || line < 1 || line > lines.length ||
        !Number.isSafeInteger(column) || column < 1 || column > lines[line - 1].length + 1) throw Error('Invalid saved edit range');
    return starts[line - 1] + column - 1;
  }
  const updates = edits.map(edit => {
    const r = edit?.range;
    if (!r || typeof edit.text !== 'string') throw Error('Invalid saved text edit');
    const start = offset(r.startLineNumber, r.startColumn);
    const end = offset(r.endLineNumber, r.endColumn);
    if (end < start) throw Error('Invalid saved text edit range');
    return { start, end, text: edit.text };
  }).sort((a, b) => b.start - a.start || b.end - a.end);
  let lastStart = content.length + 1;
  for (const update of updates) {
    if (update.end > lastStart || (update.start === lastStart && update.start === update.end)) throw Error('Overlapping saved edits');
    content = content.slice(0, update.start) + update.text + content.slice(update.end);
    lastStart = update.start;
  }
  return content;
}

export function reconstructRequestEdits(timeline, requestId) {
  if (!timeline || !Array.isArray(timeline.fileBaselines) || !Array.isArray(timeline.operations) || !requestId) {
    throw Error('Invalid saved editing timeline');
  }
  const files = new Map();
  for (const pair of timeline.fileBaselines) {
    const baseline = pair?.[1];
    if (baseline?.requestId !== requestId) continue;
    const key = uriKey(baseline.uri);
    if (files.has(key) || typeof baseline.content !== 'string' || !Number.isSafeInteger(baseline.epoch)) throw Error('Invalid or duplicate file baseline');
    files.set(key, { uri: baseline.uri, before: baseline.content, after: baseline.content, epoch: baseline.epoch, kind: 'update' });
  }
  const operations = timeline.operations.filter(op => op?.requestId === requestId);
  let lastEpoch = -1;
  for (const operation of operations) {
    if (!Number.isSafeInteger(operation.epoch) || operation.epoch < lastEpoch) throw Error('Invalid saved edit order');
    lastEpoch = operation.epoch;
    if (!['create', 'textEdit', 'delete'].includes(operation.type)) throw Error('Unsupported saved file operation: ' + operation.type);
    const key = uriKey(operation.uri);
    let file = files.get(key);
    if (operation.type === 'create') {
      if (file || typeof operation.initialContent !== 'string' || operation.notebookViewType) throw Error('Unsupported saved file creation');
      file = { uri: operation.uri, before: '', after: operation.initialContent, epoch: operation.epoch, kind: 'add' };
      files.set(key, file);
    } else {
      if (!file || operation.epoch < file.epoch || file.kind === 'delete') throw Error('Missing saved file baseline');
      if (operation.type === 'textEdit') file.after = applyTextEdits(file.after, operation.edits);
      else {
        if (typeof operation.finalContent !== 'string' || operation.finalContent !== file.after) throw Error('Saved deletion does not match reconstructed content');
        file.after = '';
        file.kind = file.kind === 'add' ? 'transient' : 'delete';
      }
    }
  }
  return [...files.values()].filter(file => file.kind !== 'transient' && (file.before !== file.after || file.kind !== 'update'))
    .map(({ uri, before, after, kind }) => ({ uri, before, after, kind }));
}

/**
 * Recover a completed, insertion-only VS Code textEditGroup when newer VS Code
 * versions have compacted its editing timeline. The edit must be exactly
 * reversible against the current project file; otherwise return undefined.
 */
export function reconstructCompletedInsertion(group, workspaceDir) {
  if (!group || group.kind !== 'textEditGroup' || group.done !== true || !workspaceDir) return undefined;
  const uri = group.uri;
  if (uri?.scheme !== 'file' || uri.authority) return undefined;
  const filename = typeof uri.fsPath === 'string' ? uri.fsPath : undefined;
  if (!filename || !path.isAbsolute(filename)) return undefined;
  const workspace = realpathSync(workspaceDir);
  let resolvedFile;
  try {
    resolvedFile = realpathSync(filename);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    throw error;
  }
  const relative = path.relative(workspace, resolvedFile);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return undefined;
  const info = statSync(resolvedFile);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) return undefined;
  const after = readFileSync(resolvedFile, 'utf8');
  const edits = (Array.isArray(group.edits) ? group.edits.flat(Infinity) : []).filter(Boolean);
  if (edits.length !== 1) return undefined;
  const edit = edits[0];
  const range = edit?.range;
  if (!range || typeof edit.text !== 'string' || !edit.text || range.startLineNumber !== range.endLineNumber ||
      range.startColumn !== range.endColumn) return undefined;
  const lines = after.split(/\r\n|\r|\n/);
  const starts = [0];
  for (const match of after.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
  const line = range.startLineNumber;
  const column = range.startColumn;
  if (!Number.isSafeInteger(line) || line < 1 || line > lines.length ||
      !Number.isSafeInteger(column) || column < 1 || column > lines[line - 1].length + 1) return undefined;
  const offset = starts[line - 1] + column - 1;
  if (after.slice(offset, offset + edit.text.length) !== edit.text) return undefined;
  const before = after.slice(0, offset) + after.slice(offset + edit.text.length);
  if (before.slice(0, offset) + edit.text + before.slice(offset) !== after) return undefined;
  return { uri: { scheme: 'file', path: uri.path }, before, after, kind: 'update' };
}
