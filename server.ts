import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { hostname } from 'node:os';
import { type BbPluginApi, type PluginServerBridgeHost } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { contract } from './contract.js';
import { profileErrorCode, readProfileOperation } from './profile-service.mjs';
import { hash, historyArchive, modelId, providerId, savedTurns, turnDeltas, type SavedTurn } from './native-history.js';

type Binding = { sessionId: string; cwd: string; threadId: string; deletedAt: number | null };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const httpStatus = (error: unknown) => (error as { status?: number } | null)?.status;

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
    nativeBindings: { type: 'string', label: 'Imported BB chats by VS Code profile', default: '{}' },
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
        PROFILE_SIZE_LIMIT: cause instanceof Error ? cause.message : 'The saved profile file exceeds the read limit.',
        UNSUPPORTED_HISTORY: 'This saved chat uses a history format the importer could not read. Check the vscode-sessions plugin log for details.',
      };
      throw new Error(messages[code] || 'Saved VS Code profile could not be read. Check the vscode-sessions plugin log for details.');
    }
  }
  async function request(operation: string, payload: object, signal?: AbortSignal): Promise<unknown> {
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
          stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal,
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
  const profileKey = (profile: string) => pathKey(profile || join(process.env.APPDATA || '', 'Code - Insiders'));
  async function bindings() {
    const { nativeBindings, profile } = await settings.get();
    const key = profileKey(profile);
    const profiles: Record<string, Record<string, Binding>> = JSON.parse(nativeBindings || '{}');
    return { profiles, key, chats: profiles[key] ?? {} };
  }
  async function getThread(threadId: string) {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      return thread.deletedAt == null ? thread : null;
    }
    catch (error) { if (httpStatus(error) === 404) return null; throw error; }
  }
  async function snapshot(sessionId: string) {
    const destination = (await assignments()).chats[sessionId];
    return contract.importSnapshot.output.parse(await readProfile('importSnapshot', { sessionId, destination }));
  }
  let bridgeHost: PluginServerBridgeHost | undefined;
  const active = new Map<string, AbortController>();
  const syncing = new Set<string>();
  const replays = new Map<string, { token: string; turn: SavedTurn; admitted: boolean }>();
  const replayPrefix = 'vscode-sessions:history:';
  bb.experimental_hooks.on('message.dispatch', context => {
    if (context.thread.providerId !== providerId) return { action: 'proceed' };
    const replay = replays.get(context.thread.id);
    if (context.originPluginId === bb.pluginId || context.experimental_submission?.pluginId === bb.pluginId) {
      if (!replay || context.experimental_submission?.data !== replay.token ||
          context.input.blocks.length !== 2 || context.input.blocks[0].type !== 'text' ||
          context.input.blocks[0].text !== replay.turn.text) {
        return { action: 'reject', message: 'This VS Code history replay is no longer active.' };
      }
      replay.admitted = true;
    } else if (replay) {
      return { action: 'reject', message: 'VS Code history is being synchronized. Try sending again shortly.' };
    }
    return { action: 'proceed' };
  });
  let disposed = false;
  let serial = Promise.resolve();
  function serialize<T>(task: () => Promise<T>) {
    const result = serial.then(task);
    serial = result.then(() => {}, () => {});
    return result;
  }
  async function completedTurns(threadId: string) {
    const completed = new Set<string>();
    let afterSeq: number | undefined;
    for (;;) {
      const page = await bb.sdk.threads.events.list({ threadId, types: ['turn/completed'], afterSeq, limit: 100 });
      for (const row of page) {
        const checkpoint = (row.data as { providerCheckpointId?: string }).providerCheckpointId;
        if (checkpoint) completed.add(checkpoint);
      }
      if (page.length < 100) return completed;
      afterSeq = page.at(-1)!.seq;
    }
  }
  async function append(binding: Binding, imported?: Awaited<ReturnType<typeof snapshot>>) {
    if (!bridgeHost || disposed || active.has(binding.threadId) || syncing.has(binding.threadId)) return 0;
    syncing.add(binding.threadId);
    try {
      const source = imported ?? await snapshot(binding.sessionId);
      if (source.pending) return 0;
      const stored = await completedTurns(binding.threadId);
      let count = 0;
      for (const turn of savedTurns(source.events)) {
        if (stored.has(turn.id)) continue;
        const thread = await getThread(binding.threadId);
        if (!thread || thread.status !== 'idle' || thread.providerId !== providerId || disposed) break;
        if (turn.text.trim()) {
          const replay = { token: replayPrefix + randomUUID(), turn, admitted: false };
          replays.set(binding.threadId, replay);
          const result = await bb.sdk.threads.send({
            threadId: binding.threadId, mode: 'start',
            input: [{ type: 'text', text: turn.text, mentions: [] },
              { type: 'text', text: replay.token, mentions: [], visibility: 'agent-only' }],
            originPluginId: bb.pluginId, pluginSubmission: { pluginId: bb.pluginId, data: replay.token },
          });
          if (result.delivery === 'queued') {
            await bb.sdk.threads.queuedMessages.delete({ threadId: binding.threadId, queuedMessageId: result.queuedMessage.id });
            throw new Error('BB queued the history replay. Retry synchronization when the chat is idle.');
          }
        } else {
          bridgeHost.emit(binding.threadId, turnDeltas(turn));
        }
        let persisted = false;
        for (let attempt = 0; attempt < 100 && !disposed; attempt++) {
          if (await bb.sdk.threads.events.list({ threadId: binding.threadId, types: ['turn/completed'], order: 'desc', limit: 1 })
            .then(rows => (rows[0]?.data as { providerCheckpointId?: string } | undefined)?.providerCheckpointId === turn.id)) {
            persisted = true;
            break;
          }
          await delay(100);
        }
        replays.delete(binding.threadId);
        if (!persisted) throw new Error('BB did not confirm the synchronized VS Code turn.');
        count++;
      }
      return count;
    } finally {
      replays.delete(binding.threadId);
      syncing.delete(binding.threadId);
    }
  }
  bb.providers.register({
    id: providerId,
    displayName: 'VS Code Local Sessions',
    experimental_placement: 'server',
    completedTurnDisplay: 'collapse',
    extensionKinds: { notification: { item: z.object({ text: z.string().max(500000), severity: z.enum(['info', 'warning', 'error']) }) } },
    capabilities: {
      supportsServiceTier: false, supportsNativeUserQuestion: false, fork: 'none',
      supportsManualCompaction: false, supportsThreadArchive: false, supportsThreadRename: false,
      permissionModes: ['accept-edits'], reasoningLevels: ['none'],
    },
    composerActions: [],
    models: { fallback: [{ id: modelId, displayName: 'VS Code selected model', description: 'Uses the model selected in VS Code',
      supportedReasoningEfforts: [{ reasoningEffort: 'none', description: 'Managed by VS Code' }],
      defaultReasoningEffort: 'none', isDefault: true }] },
    experimental_serverBridge(host) {
      bridgeHost = host;
      return {
        async threadStart() { throw new Error('Import a saved VS Code chat from the VS Code Sessions panel first.'); },
        async threadResume({ providerThreadId }) {
          if (!/^vscode-chat-session:\/\/local\/[a-zA-Z0-9_-]+$/.test(providerThreadId)) throw new Error('Invalid VS Code session identity.');
          return { providerThreadId };
        },
        async turnStart({ threadId, providerThreadId, input, clientRequestId }) {
          const replay = replays.get(threadId);
          // A replay arriving late must never be forwarded to the live editor.
          const marker = input.find(item => item.type === 'text' && item.visibility === 'agent-only' && item.text.startsWith(replayPrefix));
          if (marker) {
            if (!replay?.admitted || marker.type !== 'text' || marker.text !== replay.token ||
                input.length !== 2 || input[0].type !== 'text' || input[0].text !== replay.turn.text) {
              throw new Error('This VS Code history replay is no longer active.');
            }
            replay.admitted = false;
            setTimeout(() => {
              if (!disposed) host.emit(threadId, turnDeltas(replay.turn, clientRequestId));
            }, 0);
            return;
          }
          if (active.has(threadId) || syncing.has(threadId)) throw new Error('VS Code synchronization is in progress. Try again.');
          if (input.some(item => item.type !== 'text' || item.mentions?.length)) throw new Error('This bridge currently sends plain text prompts.');
          const text = input.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n').trim();
          if (!text || text.length > 8192) throw new Error('Enter a text prompt of up to 8192 characters.');
          const controller = new AbortController();
          active.set(threadId, controller);
          try {
            const binding = (await bindings()).chats[providerThreadId];
            const { workspace } = await settings.get();
            if (!binding || binding.threadId !== threadId || pathKey(binding.cwd) !== pathKey(workspace)) {
              throw new Error('Open the matching workspace in the Local ACP bridge before sending a prompt.');
            }
            const before = await snapshot(providerThreadId);
            if (before.pending) throw new Error('Wait for the current VS Code response to finish.');
            const known = new Set(savedTurns(before.events).map(turn => turn.id));
            const persisted = await completedTurns(threadId);
            if ([...known].some(id => !persisted.has(id))) throw new Error('Sync the new VS Code messages before continuing in BB.');
            void (async () => {
              await delay(0);
              try {
                if (controller.signal.aborted) throw new Error('Stopped in BB.');
                await request('continue', { sessionId: providerThreadId, text }, controller.signal);
                for (let attempt = 0; attempt < 30 && !controller.signal.aborted; attempt++) {
                  const after = await snapshot(providerThreadId);
                  const newTurns = savedTurns(after.events).filter(turn => !known.has(turn.id));
                  if (!after.pending && newTurns.length === 1 && newTurns[0].text.trim() === text) {
                    if (!disposed) host.emit(threadId, turnDeltas(newTurns[0], clientRequestId));
                    return;
                  }
                  await delay(250);
                }
                throw new Error('Could not match the saved VS Code reply. Refresh the imported chat to recover its history.');
              } catch (error) {
                const id = 'bb-' + clientRequestId;
                if (!disposed) host.emit(threadId, [
                  { kind: 'turn.open', providerTurnId: id },
                  { kind: 'input.accepted', clientRequestId, providerTurnId: id },
                  { kind: 'turn.boundary', providerTurnId: id, status: controller.signal.aborted ? 'interrupted' : 'failed' },
                ]);
                bb.log.warn('[vscode-sessions] Local ACP turn was not confirmed: ' + (error instanceof Error ? error.message : 'unknown error'));
              } finally { active.delete(threadId); }
            })();
          } catch (error) { active.delete(threadId); throw error; }
        },
        async threadStop({ threadId }) { active.get(threadId)?.abort(); return {}; },
      };
    },
  });
  async function importNative({ sessionId, reimport, projectId, sectionId }: {
    sessionId: string; reimport?: boolean; projectId?: string; sectionId?: string;
  }) {
    if (!bridgeHost) throw new Error('This BB build has no server-side provider bridge.');
    const { profiles, key, chats } = await bindings();
    const previous = chats[sessionId];
    if (previous && await getThread(previous.threadId)) {
      await append(previous);
      return { threadId: previous.threadId, cwd: previous.cwd, created: false };
    }
    if (previous && !reimport) throw new Error('This chat was deleted in BB. Use Import again to restore it.');
    const source = await snapshot(sessionId);
    if (source.pending || !savedTurns(source.events).length) throw new Error('Wait until VS Code saves a completed turn.');
    const cwd = source.cwd;
    if (!projectId) {
      const configured = await bb.sdk.projects.list();
      const local = (await bb.sdk.hosts.list({ type: 'persistent' }))
        .filter(host => host.name.toLowerCase() === hostname().toLowerCase());
      const localIds = new Set(local.map(host => host.id));
      const ready = await bb.sdk.environments.list({ path: cwd, status: 'ready', limit: 100 });
      const projects = new Set(ready.filter(row => row.path && pathKey(row.path) === pathKey(cwd)
        && (!localIds.size || localIds.has(row.hostId))).map(row => row.projectId));
      for (const project of configured) {
        if (project.sources.some(source => localIds.has(source.hostId) && pathKey(source.path) === pathKey(cwd))) projects.add(project.id);
      }
      if (!projects.size && pathKey(cwd) === pathKey(win32.parse(cwd).root)) {
        await ensureWorkspace(cwd);
        for (const row of await bb.sdk.environments.list({ path: cwd, status: 'ready', limit: 100 })) {
          if (row.path && pathKey(row.path) === pathKey(cwd) && (!localIds.size || localIds.has(row.hostId))) projects.add(row.projectId);
        }
      }
      if (!projects.size && local.length === 1) {
        const project = await bb.sdk.projects.create({
          name: win32.basename(cwd), source: { type: 'local_path', path: cwd, hostId: local[0].id },
        });
        projects.add(project.id);
      }
      if (projects.size !== 1) throw new Error('Select a unique BB project for this workspace.');
      [projectId] = projects;
    }
    const project = await bb.sdk.projects.get({ projectId });
    if (!sectionId) {
      const name = 'VS Code · ' + cwd;
      const sections = await bb.sdk.threadSections.list();
      sectionId = (sections.find(section => section.name === name) ?? await bb.sdk.threadSections.create({ name })).id;
    }
    const threadId = 'vscode-import-' + hash(key + '\0' + sessionId + '\0' + (previous?.threadId ?? '')).slice(0, 40);
    const existing = await getThread(threadId);
    if (!existing) {
      const file = historyArchive({ threadId, sessionId, title: source.title, projectId, projectName: project.name });
      await bb.sdk.threads.experimental_import({ file: new Uint8Array(file) });
    } else if (existing.providerId !== providerId || existing.projectId !== projectId) {
      throw new Error('The saved import belongs to another BB project.');
    }
    await bb.sdk.threads.update({ threadId, sectionId, model: modelId, reasoningLevel: 'none' });
    chats[sessionId] = { sessionId, cwd, threadId, deletedAt: null };
    profiles[key] = chats;
    await settings.experimental_set({ nativeBindings: JSON.stringify(profiles) });
    await append(chats[sessionId], source);
    return { threadId, cwd, created: !existing };
  }
  const syncStatus: { running: boolean; lastChecked: string | null; error: string | null;
    chats: Array<{ sessionId: string; title: string; synced: number; error: string | null }> } =
    { running: false, lastChecked: null, error: null, chats: [] };
  async function sync() {
    if (disposed || syncStatus.running || !bridgeHost) return;
    syncStatus.running = true;
    try {
      if (!(await settings.get()).autoSync) return;
      syncStatus.error = null;
      syncStatus.chats = [];
      for (const binding of Object.values((await bindings()).chats)) {
        if (disposed) break;
        try {
          const thread = await getThread(binding.threadId);
          if (thread?.providerId === providerId) {
            syncStatus.chats.push({ sessionId: binding.sessionId, title: thread.title ?? 'VS Code', synced: await append(binding), error: null });
          }
        } catch (error) {
          syncStatus.chats.push({ sessionId: binding.sessionId, title: 'VS Code', synced: 0,
            error: error instanceof Error ? error.message : 'Synchronization failed.' });
        }
      }
      syncStatus.lastChecked = new Date().toISOString();
    } catch (error) { syncStatus.error = error instanceof Error ? error.message : 'Synchronization failed.'; }
    finally { syncStatus.running = false; }
  }
  const timer = setInterval(() => void sync(), 15000);
  bb.onDispose(() => {
    disposed = true;
    clearInterval(timer);
    for (const controller of active.values()) controller.abort();
  });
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
    async nativeBindings() {
      const rows = [];
      for (const binding of Object.values((await bindings()).chats)) {
        const live = await getThread(binding.threadId);
        rows.push({ ...binding, deletedAt: live ? null : Date.now() });
      }
      return { bindings: rows };
    },
    async nativeImport(input) { return serialize(() => importNative(input)); },
    async nativeSyncStatus() { return { ...syncStatus, enabled: (await settings.get()).autoSync }; },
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
