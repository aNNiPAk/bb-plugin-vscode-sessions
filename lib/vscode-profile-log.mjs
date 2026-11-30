// Read VS Code's object mutation journal without executing values from it.
// A changing or incomplete journal must be retried, never imported partially.
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);

function containerAt(root, path) {
  if (!Array.isArray(path) || path.length === 0 || path.length > 128) throw Error('Invalid journal path');
  let current = root;
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    if (!(typeof key === 'string' || Number.isSafeInteger(key)) || forbiddenKeys.has(String(key)) ||
        (typeof key === 'number' && (key < 0 || key > 1000000))) throw Error('Invalid journal path');
    if (current === null || typeof current !== 'object') throw Error('Invalid journal structure');
    if (i < path.length - 1) current = current[key];
  }
}

function parentAt(root, path) {
  containerAt(root, path);
  let parent = root;
  for (let i = 0; i < path.length - 1; i++) parent = parent[path[i]];
  if (parent === null || typeof parent !== 'object') throw Error('Invalid journal parent');
  return parent;
}

export function readMutationLog(text) {
  if (!text.endsWith('\n')) throw Error('Incomplete journal; retry after the editor finishes writing');
  let state;
  let initialized = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (!entry || !Number.isInteger(entry.kind)) throw Error('Invalid journal entry');
    if (entry.kind === 0) {
      if (initialized || !entry.v || typeof entry.v !== 'object' || Array.isArray(entry.v)) throw Error('Invalid initial entry');
      state = entry.v;
      initialized = true;
      continue;
    }
    if (!initialized) throw Error('Missing initial entry');
    const parent = parentAt(state, entry.k);
    const key = entry.k.at(-1);
    if (entry.kind === 1) parent[key] = entry.v;
    else if (entry.kind === 3) parent[key] = undefined;
    else if (entry.kind === 2) {
      const arr = parent[key] ?? [];
      if (!Array.isArray(arr) || (entry.v !== undefined && !Array.isArray(entry.v)) ||
          (entry.i !== undefined && (!Number.isSafeInteger(entry.i) || entry.i < 0 || entry.i > arr.length))) throw Error('Invalid journal array update');
      if (entry.i !== undefined) arr.length = entry.i;
      if (entry.v) arr.push(...entry.v);
      parent[key] = arr;
    } else throw Error('Unknown journal operation');
  }
  if (!initialized) throw Error('Empty journal');
  return state;
}
