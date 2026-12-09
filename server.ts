import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { contract } from './contract.js';
import { profileErrorCode, readProfileOperation } from './profile-service.mjs';

export default function register(bb: BbPluginApi) {
  const settings = bb.settings.define({
    node: { type: 'string', label: 'Node.js executable path', default: '' },
    client: { type: 'string', label: 'catalog-client.mjs path for live chat bridge', default: '' },
    relay: { type: 'string', label: 'WindowsPipe.exe path', default: '' },
    pipe: { type: 'string', label: 'Local ACP pipe name', default: '' },
    workspace: { type: 'string', label: 'Local VS Code workspace path', default: '' },
    profile: { type: 'string', label: 'VS Code Insiders user data directory', default: '' },
    autoSync: { type: 'boolean', label: 'Automatically sync imported chats', default: false },
    folderRules: { type: 'string', label: 'Folder import rules by profile', default: '{}' },
    importAssignments: { type: 'string', label: 'Manual import destinations by profile', default: '{}' },
  });
  let running = 0;
  const prepared = new Map<string, number>();
  async function ensureWorkspace(workspace: string): Promise<void> {
    if (!isAbsolute(workspace) || !/^[a-zA-Z]:[\\/]/.test(workspace)) throw new Error('Only local Windows drive paths are supported.');
    const key = workspace.toLowerCase().replace(/[\\/]+$/, '');
    if ((prepared.get(key) ?? 0) > Date.now()) return;
    const { client } = await settings.get();
    const root = dirname(dirname(client));
    const bbPath = join(process.env.USERPROFILE || '', '.bb', 'bin', 'bb.cmd');
    if (![root, bbPath].every(isAbsolute)) throw new Error('Cannot locate the BB workspace preparation tool.');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('pwsh.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        join(root, 'scripts', 'ensure-bb-workspace.ps1'), '-ExistingRoot', root, '-Workspace', workspace, '-BbPath', bbPath],
      { stdio: 'ignore', windowsHide: true });
      const timeout = setTimeout(() => child.kill(), 90000);
      child.once('error', () => { clearTimeout(timeout); reject(new Error('Could not start BB workspace preparation.')); });
      child.once('close', code => {
        clearTimeout(timeout);
        if (code !== 0) reject(new Error('Could not prepare a unique local BB workspace for this folder.'));
        else resolve();
      });
    });
    prepared.set(key, Date.now() + 60000);
  }
  async function readProfile(operation: string, payload: object): Promise<unknown> {
    const { profile } = await settings.get();
    const userData = profile || join(process.env.APPDATA || '', 'Code - Insiders');
    if (process.platform !== 'win32' || !isAbsolute(userData)) {
      throw new Error('Set the VS Code user data directory in the plugin settings.');
    }
    try {
      return await readProfileOperation(userData, { ...payload, operation });
    } catch (cause) {
      const code = profileErrorCode(cause);
      const detail = `${cause instanceof Error ? cause.name : 'Error'}: ${cause instanceof Error ? cause.message : String(cause)}\n${cause instanceof Error ? cause.stack ?? '' : ''}`
        .replaceAll(userData, '<VS Code profile>')
        .replace(/vscode-chat-session:\/\/local\/[a-zA-Z0-9_-]+/g, '<VS Code chat>')
        .replace(/[A-Z]:\\[^\s"']+/gi, '<local path>')
        .replace(/(?:Bearer\s+)[^\s]+/gi, 'Bearer <redacted>')
        .slice(0, 2400);
      const sessionId = typeof (payload as { sessionId?: unknown }).sessionId === 'string'
        ? createHash('sha256').update((payload as { sessionId: string }).sessionId).digest('hex').slice(0, 12)
        : 'none';
      bb.log.error(`[vscode-sessions] operation=${operation} code=${code} session=${sessionId} detail=${detail}`);
      const messages: Record<string, string> = {
        PROFILE_BUSY: 'VS Code is still saving this chat. Try again after the response completes.',
        UNSUPPORTED_ATTACHMENT: 'This chat has an attachment that cannot yet be imported.',
        UNSUPPORTED_EDITS: 'This chat has file changes that cannot be reconstructed safely.',
        DUPLICATE_SESSION: 'A saved session appears in multiple workspace folders; resolve the duplicate before importing.',
        UNSUPPORTED_HISTORY: 'This chat exceeds an import limit. Check the vscode-sessions plugin log for details.',
      };
      throw new Error(messages[code] || 'Saved VS Code profile could not be read. Check the vscode-sessions plugin log for details.');
    }
  }
  async function request(operation: string, payload: object): Promise<unknown> {
    if (running >= 2) throw new Error('Both VS Code session connections are busy. Try again.');
    running++;
    try {
      const { node, client, relay, pipe, workspace } = await settings.get();
      if (operation !== 'continue' || process.platform !== 'win32' || ![node, client, relay, workspace].every(isAbsolute) ||
          !/^vscode-local-acp-[a-f0-9]{32}$/.test(pipe)) {
        throw new Error('Set the Windows bridge paths, workspace and pipe in the plugin settings.');
      }
      return await new Promise((resolve, reject) => {
        const args = [client, relay, pipe, workspace];
        const child = spawn(node, args, {
          stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
        const timeout = setTimeout(() => child.kill(), 100000);
        let output = '';
        let diagnostics = '';
        child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
        child.stdout.setEncoding('utf8').on('data', chunk => {
          output += chunk;
          if (output.length > 2_000_000) child.kill();
        });
        child.stdin.on('error', () => {});
        child.stdin.end(JSON.stringify({ ...payload, operation }));
        child.once('error', () => {
          clearTimeout(timeout);
          reject(new Error('Could not launch the local VS Code catalog client.'));
        });
        child.once('close', code => {
          clearTimeout(timeout);
          if (code !== 0) {
            const failureCode = diagnostics.match(/(?:^|\n)(PROFILE_BUSY|UNSUPPORTED_ATTACHMENT|UNSUPPORTED_EDITS|DUPLICATE_SESSION|UNSUPPORTED_HISTORY|PROFILE_READ_FAILED)(?:\r?\n|$)/)?.[1] ?? 'UNKNOWN';
            const detail = diagnostics.split(/\r?\n/).slice(1).join(' ').trim().slice(0, 1200);
            const sessionId = typeof (payload as { sessionId?: unknown }).sessionId === 'string'
              ? createHash('sha256').update((payload as { sessionId: string }).sessionId).digest('hex').slice(0, 12)
              : 'none';
            bb.log.error(`[vscode-sessions] operation=${operation} code=${failureCode} session=${sessionId} detail=${detail || 'No diagnostic details returned.'}`);
            return reject(new Error('VS Code bridge is unavailable. Check that the matching workspace is open.'));
          }
          try {
            resolve(JSON.parse(output));
          } catch {
            reject(new Error('VS Code returned an invalid catalog response.'));
          }
        });
      });
    } finally {
      running--;
    }
  }

  const pathKey = (value: string) => win32.normalize(value).replace(/\\+$/, '').toLowerCase();
  async function assignments() {
    const { profile, importAssignments } = await settings.get();
    const key = pathKey(profile || join(process.env.APPDATA || '', 'Code - Insiders'));
    const profiles: Record<string, Record<string, string>> = JSON.parse(importAssignments || '{}');
    return { profiles, key, chats: profiles[key] ?? {} };
  }
  async function rules() {
    const { profile, folderRules } = await settings.get();
    const key = pathKey(profile || join(process.env.APPDATA || '', 'Code - Insiders'));
    const profiles: Record<string, Record<string, string[]>> = JSON.parse(folderRules || '{}');
    const folders = profiles[key] ?? {};
    return { profiles, key, folders };
  }
  async function listProfile() {
    const sessions = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = contract.list.output.parse(await readProfile('list', cursor ? { cursor } : {}));
      if (page.problems?.length) throw new Error('Не удалось прочитать весь каталог для автоимпорта.');
      sessions.push(...page.sessions.filter(session => session.cwd));
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) throw new Error('Повтор страницы каталога.');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return sessions;
  }
  let savingRules = Promise.resolve();
  let savingAssignments = Promise.resolve();
  bb.rpc.register(contract, {
    async folderConfig() { return { folders: Object.keys((await rules()).folders) }; },
    async setFolderConfig({ cwd, enabled }) {
      const save = savingRules.then(async () => {
        const { profiles, key, folders } = await rules();
        const folder = pathKey(cwd);
        if (enabled && !Object.hasOwn(folders, folder)) {
          folders[folder] = (await listProfile()).filter(s => pathKey(s.cwd) === folder).map(s => s.sessionId);
        } else if (!enabled) delete folders[folder];
        profiles[key] = folders;
        await settings.experimental_set({ folderRules: JSON.stringify(profiles) });
        return { folders: Object.keys(folders) };
      });
      savingRules = save.then(() => {}, () => {});
      return save;
    },
    async folderCandidates() {
      const { folders } = await rules();
      if (!Object.keys(folders).length) return { sessions: [] };
      const baseline = new Map(Object.entries(folders).map(([folder, ids]) => [folder, new Set(ids)]));
      return { sessions: (await listProfile()).filter(s => baseline.get(pathKey(s.cwd))?.has(s.sessionId) === false) };
    },
    async syncConfig() {
      const { autoSync, workspace } = await settings.get();
      return { enabled: autoSync, workspace };
    },
    async setSyncConfig({ enabled }) {
      await settings.experimental_set({ autoSync: enabled });
      return { enabled };
    },
    async list(input) { return contract.list.output.parse(await readProfile('list', input)); },
    async history(input) { return contract.history.output.parse(await readProfile('history', input)); },
    async search(input) { return contract.search.output.parse(await readProfile('search', input)); },
    async assignImport({ sessionIds, cwd }) {
      const save = savingAssignments.then(async () => {
        const { profiles, key, chats } = await assignments();
        await readProfile('validateAssignment', { sessionIds });
        if (sessionIds.some(id => chats[id] && pathKey(chats[id]) !== pathKey(cwd))) {
          throw new Error('Some selected chats already have an import destination. Retry them with the original project.');
        }
        for (const id of sessionIds) chats[id] = cwd;
        profiles[key] = chats;
        await settings.experimental_set({ importAssignments: JSON.stringify(profiles) });
        return { ok: true as const };
      });
      savingAssignments = save.then(() => {}, () => {});
      return save;
    },
    async importSnapshot(input) {
      const destination = (await assignments()).chats[input.sessionId];
      const snapshot = contract.importSnapshot.output.parse(await readProfile('importSnapshot', { ...input, destination }));
      if (!snapshot.pending && snapshot.events.length && (!destination || pathKey(snapshot.cwd) !== pathKey(destination))) {
        await ensureWorkspace(snapshot.cwd);
      }
      return snapshot;
    },
    async continue(input) {
      const location = await readProfile('locate', { sessionId: input.sessionId });
      const { workspace } = await settings.get();
      if (!location || typeof location !== 'object' || !('cwd' in location) || typeof location.cwd !== 'string' ||
          !isAbsolute(workspace) || win32.normalize(location.cwd).replace(/\\+$/, '').toLowerCase() !==
            win32.normalize(workspace).replace(/\\+$/, '').toLowerCase()) {
        throw new Error('Open the matching folder in the prepared VS Code editor before continuing this chat.');
      }
      return contract.continue.output.parse(await request('continue', input));
    },
  });
}
