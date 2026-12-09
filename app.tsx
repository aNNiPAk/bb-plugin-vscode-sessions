import { useEffect, useRef, useState } from 'react';
import { definePluginApp, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { contract, Session, SessionEvent } from './contract.js';

const button = 'rounded-md border px-3 py-1.5 disabled:opacity-50';
type Binding = { sessionId: string; threadId: string; cwd: string; deletedAt: unknown };
type ImportWorkspace = { id: string; projectId: string; path: string; lifecycle?: { teardown?: unknown } };
type NamedDestination = { id: string; name: string };
const workspaceKey = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const bindingKey = (s: { sessionId: string; cwd: string }) =>
  JSON.stringify([s.cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), s.sessionId]);

function HistoryText({ text }: { text: string }) {
  const parts = [];
  let offset = 0;
  for (const match of text.matchAll(/\[((?:\\.|[^\]\\])*)\]\(<(file:\/\/\/[^>\r\n]+)>\)/g)) {
    let url: URL;
    try { url = new URL(match[2]); } catch { continue; }
    if (url.hostname || url.search || !/^\/[A-Za-z]:\//.test(url.pathname)) continue;
    const range = /^#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(url.hash);
    if (url.hash && !range) continue;
    parts.push(text.slice(offset, match.index));
    const href = 'vscode-insiders://file' + url.pathname + (range ? ':' + range[1] : '');
    parts.push(<a key={match.index} href={href} className="underline">{match[1].replace(/\\([\\[\]])/g, '$1')}</a>);
    offset = match.index + match[0].length;
  }
  return <>{parts}{text.slice(offset)}</>;
}

function mergeReply(events: SessionEvent[]): SessionEvent[] {
  const result: SessionEvent[] = [];
  for (const event of events) {
    const previous = result.at(-1);
    if (previous?.kind === 'agent_message_chunk' && event.kind === previous.kind) {
      result[result.length - 1] = { ...previous, text: (previous.text ?? '') + (event.text ?? '') };
    } else {
      result.push(event);
    }
  }
  return result;
}

function Catalog() {
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [query, setQuery] = useState('');
  const [contentQuery, setContentQuery] = useState('');
  const [contentResults, setContentResults] = useState<{
    query: string; matches: Array<{ session: Session; excerpt: string }>; total: number; unreadable: number;
  }>();
  const [previewQuery, setPreviewQuery] = useState('');
  const searchMatchFocused = useRef(false);
  const [checked, setChecked] = useState(new Set<string>());
  const [unassignedSelection, setUnassignedSelection] = useState(new Set<string>());
  const unassignedPanel = useRef<HTMLDetailsElement>(null);
  const [destinations, setDestinations] = useState<{ projects: NamedDestination[]; sections: NamedDestination[]; workspaces: ImportWorkspace[] }>();
  const [destinationProject, setDestinationProject] = useState('');
  const [destinationWorkspace, setDestinationWorkspace] = useState('');
  const [destinationSection, setDestinationSection] = useState('');
  const [placement, setPlacement] = useState<{ completed: number; errors: string[] }>();
  const [bindings, setBindings] = useState(new Map<string, Binding>());
  const [bindingsReady, setBindingsReady] = useState(false);
  const [bindingsMessage, setBindingsMessage] = useState('');
  const [selected, setSelected] = useState<Session>();
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [pendingReply, setPendingReply] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [catalogUpdatedAt, setCatalogUpdatedAt] = useState<string>();
  const [failedSessions, setFailedSessions] = useState(new Set<string>());
  const [catalogProblems, setCatalogProblems] = useState<Array<{ sessionId: string; message: string }>>([]);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [copyFallback, setCopyFallback] = useState('');
  const [importResult, setImportResult] = useState<{ total: number; done: number; imported: number; existing: number; skipped: number; failures: string[] }>();
  const [autoSync, setAutoSync] = useState(false);
  const [folders, setFolders] = useState<string[]>([]);
  const [syncStatus, setSyncStatus] = useState<{
    enabled: boolean; running: boolean; lastChecked: string | null; error: string | null;
    chats: Array<{ sessionId: string; title: string; synced: number; error: string | null }>;
  }>();
  const polling = useRef<Promise<void> | undefined>(undefined);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;

  useEffect(() => {
    let stopped = false;
    void rpcRef.current.call('folderConfig', {}).then(result => {
      if (!stopped) setFolders(result.folders);
    }).catch(() => { if (!stopped) setError('Не удалось загрузить настройки папок.'); });
    void rpcRef.current.call('syncConfig', {}).then(result => {
      if (!stopped) setAutoSync(result.enabled);
    }).catch(() => {
      if (!stopped) setError('Could not load synchronization settings.');
    });
    const refresh = async () => {
      try {
        const response = await fetch('/api/v1/threads/vscode-sync-status');
        if (response.ok) {
          const next = await response.json();
          if (!stopped) setSyncStatus(next);
        }
      } catch {
        if (!stopped) setSyncStatus(undefined);
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => { stopped = true; clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (!selected || busy) return;
    let stopped = false;
    const timer = setInterval(() => {
      if (document.hidden || polling.current) return;
      polling.current = rpcRef.current.call('history', { sessionId: selected.sessionId })
        .then(history => {
          if (!stopped) {
            setEvents(history.events);
            setPendingReply(history.pending);
            setSessions(previous => previous.map(session =>
              session.sessionId === selected.sessionId && session._meta?.active !== history.pending
                ? { ...session, _meta: { ...session._meta, active: history.pending } }
                : session));
          }
        }, () => {
          // Keep the last coherent snapshot until the next successful read.
        })
        .finally(() => { polling.current = undefined; });
    }, 2500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [selected, busy]);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await polling.current;
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'VS Code session request failed.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void list(); }, []);
  const list = () => run(readCatalog);
  const open = (session: Session, matchQuery = '') => run(async () => {
    setCopyStatus('');
    setCopyFallback('');
    searchMatchFocused.current = false;
    setPreviewQuery(matchQuery);
    setEvents([]);
    setPendingReply(false);
    if (matchQuery) setSelected(session);
    const history = await rpc.call('history', { sessionId: session.sessionId });
    setEvents(history.events);
    setPendingReply(history.pending);
    setSelected(session);
    setPrompt('');
  });
  async function importOne(session: Session, reimport = false) {
    const response = await fetch('/api/v1/threads/import-vscode-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.sessionId, ...(reimport ? { reimport: true } : {}) }),
    });
    const result = await response.json().catch(() => null);
    if (response.status === 404) {
      throw new Error('В запущенном BB недоступен API импорта (HTTP 404). Нужен патч для этой версии BB.');
    }
    if (!response.ok || typeof result?.threadId !== 'string') {
      throw new Error(result?.message ?? 'VS Code import requires the patched BB server.');
    }
    const threadId: string = result.threadId;
    setBindings(previous => new Map(previous).set(bindingKey(session), {
      cwd: session.cwd, sessionId: session.sessionId, threadId, deletedAt: null,
    }));
    return { threadId, created: response.status === 201 };
  }
  async function bbRequest<T>(route: string, init?: RequestInit): Promise<T> {
    const response = await fetch('/api/v1/' + route, init);
    if (!response.ok) throw new Error('BB не смог выполнить запрос (' + response.status + ').');
    return response.json();
  }
  const loadDestinations = () => run(async () => {
    const [projects, sections] = await Promise.all([
      bbRequest<NamedDestination[]>('projects'),
      bbRequest<NamedDestination[]>('thread-sections'),
    ]);
    const workspaces: ImportWorkspace[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await bbRequest<ImportWorkspace[]>('environments?status=ready&limit=100&offset=' + offset);
      workspaces.push(...page);
      if (page.length < 100) break;
      if (offset >= 9900) throw new Error('Слишком много рабочих папок BB.');
    }
    const ready = workspaces.filter(item => !item.lifecycle?.teardown && typeof item.path === 'string' && /^[A-Za-z]:[\\/]/.test(item.path));
    const byPath = new Map<string, number>();
    for (const item of ready) byPath.set(workspaceKey(item.path), (byPath.get(workspaceKey(item.path)) ?? 0) + 1);
    setDestinations({ projects, sections, workspaces: ready.filter(item => byPath.get(workspaceKey(item.path)) === 1) });
  });
  const toggleUnassigned = (id: string, enabled: boolean) => setUnassignedSelection(previous => {
    const next = new Set(previous);
    if (enabled && next.size < 100) next.add(id);
    if (!enabled) next.delete(id);
    return next;
  });
  const placeUnassigned = () => run(async () => {
    const workspace = destinations?.workspaces.find(item => item.id === destinationWorkspace && item.projectId === destinationProject);
    if (!workspace || !destinationSection || !bindingsReady) return;
    const selected = sessions.filter(item => !item.cwd && unassignedSelection.has(item.sessionId));
    if (!selected.length) return;
    const errors: string[] = [];
    let completed = 0;
    const assigned = selected.filter(session => {
      const linked = [...bindings.values()].find(binding => binding.sessionId === session.sessionId && binding.deletedAt == null);
      if (!linked || workspaceKey(linked.cwd) === workspaceKey(workspace.path)) return true;
      errors.push((session.title || session.sessionId) + ' · чат уже импортирован в другую рабочую папку.');
      return false;
    });
    setPlacement(undefined);
    if (assigned.length) await rpc.call('assignImport', { sessionIds: assigned.map(item => item.sessionId), cwd: workspace.path });
    for (const session of assigned) {
      try {
        const { threadId } = await importOne({ ...session, cwd: workspace.path });
        const route = 'threads/' + encodeURIComponent(threadId);
        const thread = await bbRequest<{ projectId: string; environmentId: string }>(route);
        if (thread.projectId !== workspace.projectId || thread.environmentId !== workspace.id) {
          throw new Error('BB вернул чат из другой рабочей папки.');
        }
        const updated = await bbRequest<{ sectionId: string }>(route, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sectionId: destinationSection }) });
        if (updated.sectionId !== destinationSection) throw new Error('BB не подтвердил выбранный раздел.');
        completed++;
        toggleUnassigned(session.sessionId, false);
      } catch (cause) {
        errors.push((session.title || session.sessionId) + ' · ' + (cause instanceof Error ? cause.message : 'Не удалось импортировать.'));
      }
    }
    setPlacement({ completed, errors });
  });
  const refreshPreview = (session: Session) => run(async () => {
    const history = await rpc.call('history', { sessionId: session.sessionId });
    setEvents(history.events);
    setPendingReply(history.pending);
  });
  const importSession = (session: Session, reimport = false) => run(async () => {
    const result = await importOne(session, reimport);
    navigate.toThread(result.threadId);
  });
  function sessionAction(session: Session, disabled = false) {
    const binding = bindings.get(bindingKey(session));
    if (binding && binding.deletedAt == null) {
      return <button className={button} onClick={() => navigate.toThread(binding.threadId)}>Открыть в BB</button>;
    }
    return <button className={button} disabled={busy || disabled} onClick={() => void importSession(session, !!binding)}>
      {binding ? 'Импортировать снова' : 'Импортировать'}
    </button>;
  }
  async function copyChatLink(link: string) {
    setCopyStatus('');
    setCopyFallback('');
    try {
      await navigator.clipboard.writeText(link);
      setCopyStatus('Ссылка скопирована.');
    } catch {
      setCopyFallback(link);
    }
  }
  function chatLinks(session: Session) {
    const id = /^vscode-chat-session:\/\/local\/([a-zA-Z0-9_-]{1,512})$/.exec(session.sessionId)?.[1];
    if (!id) return null;
    const binding = bindings.get(bindingKey(session));
    const original = (scheme: string) => `${scheme}://local-acp.vscode-local-acp/chat/${id}`;
    return <details>
      <summary>Скопировать ссылку</summary>
      <div className="flex flex-wrap gap-2 py-2">
        <button type="button" className={button} onClick={() => void copyChatLink(original('vscode-insiders'))}>VS Code Insiders</button>
        <button type="button" className={button} onClick={() => void copyChatLink(original('code-oss'))}>Code - OSS</button>
        {binding && binding.deletedAt == null && <button type="button" className={button}
          onClick={() => void copyChatLink(new URL('/threads/' + encodeURIComponent(binding.threadId), window.location.origin).href)}>Чат в BB</button>}
      </div>
      {copyStatus && <p role="status">{copyStatus}</p>}
      {copyFallback && <label className="block">Ссылка для ручного копирования
        <input className="block w-full rounded-md border p-2" readOnly value={copyFallback}
          onFocus={event => event.currentTarget.select()} />
      </label>}
    </details>;
  }
  async function readCatalog() {
    const all = new Map<string, Session>();
    const problems: Array<{ sessionId: string; message: string }> = [];
    const seenCursors = new Set<string>();
    let nextCursor: string | undefined;
    do {
      const page = await rpc.call('list', nextCursor ? { cursor: nextCursor } : {});
      for (const session of page.sessions) all.set(session.sessionId, session);
      problems.push(...(page.problems ?? []));
      nextCursor = page.nextCursor ?? undefined;
      if (nextCursor && seenCursors.has(nextCursor)) throw new Error('VS Code returned a repeated session cursor.');
      if (nextCursor) seenCursors.add(nextCursor);
    } while (nextCursor);
    setSessions([...all.values()].sort((a,b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')));
    setChecked(previous => new Set([...previous].filter(id => all.has(id))));
    setFailedSessions(previous => new Set([...previous].filter(id => all.has(id))));
    setCatalogProblems(problems);
    setLoaded(true);
    setCatalogUpdatedAt(new Date().toISOString());
    setBindingsReady(false);
    setBindingsMessage('');
    const response = await fetch('/api/v1/vscode-session-bindings').catch(() => undefined);
    if (response?.ok) {
      const body = await response.json().catch(() => null);
      if (!Array.isArray(body?.bindings)) {
        setBindingsMessage('BB вернул список привязок в неизвестном формате.');
        return;
      }
      const rows: Binding[] = body.bindings;
      const next = new Map<string, Binding>();
      for (const row of rows) {
        if (!row.cwd || !row.sessionId) continue;
        const key = bindingKey(row);
        if (!next.has(key) || row.deletedAt == null) next.set(key, row);
      }
      setBindings(next);
      setBindingsReady(true);
    } else if (response?.status === 404) {
      setBindingsMessage('BB не нашёл API привязок (HTTP 404). Проверьте патч импорта для запущенной версии BB.');
    } else {
      setBindingsMessage(response ? 'BB не вернул список привязок (HTTP ' + response.status + ').' :
        'Сервер BB недоступен. Проверьте подключение и обновите каталог.');
    }
  }
  const importGroup = (group: Session[], retryOnly = false) => run(async () => {
    if (!bindingsReady) throw new Error('Обновите каталог после запуска BB с поддержкой привязок. Это позволит пропустить удалённые чаты.');
    setImportResult(undefined);
    let imported = 0;
    let existing = 0;
    const failures: string[] = [];
    const eligible = group.filter(s => !s._meta?.active && bindings.get(bindingKey(s))?.deletedAt == null && (!retryOnly || failedSessions.has(s.sessionId)));
    const skipped = group.length - eligible.length;
    let failedIds = new Set(failedSessions);
    setImportResult({ total: group.length, done: skipped, imported, existing, skipped, failures });
    for (const session of eligible) {
      try {
        const result = await importOne(session);
        if (result.created) imported++;
        else existing++;
        failedIds.delete(session.sessionId);
      } catch (cause) {
        failures.push((session.title || session.sessionId) + ' — ' +
          (cause instanceof Error ? cause.message : 'Import failed'));
        failedIds.add(session.sessionId);
      }
      setFailedSessions(new Set(failedIds));
      setImportResult({ total: group.length, done: imported + existing + failures.length + skipped, imported, existing, skipped, failures: [...failures] });
    }
  });
  const needle = query.trim().toLocaleLowerCase();
  const visible = sessions.filter(s => s.cwd && [s.title, s.cwd].some(value => value?.toLocaleLowerCase().includes(needle)));
  const unassigned = sessions.filter(s => !s.cwd && !s._meta?.active);

  const withoutFolder = catalogProblems.filter(item => item.message.startsWith('This chat has no saved project folder'));
  const otherProblems = catalogProblems.filter(item => !withoutFolder.includes(item));
  const syncChanges = syncStatus?.chats.filter(chat => chat.synced > 0 || chat.error) ?? [];

  const dialogRef = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!selected) return;
    dialogRef.current?.showModal();
    return () => opener.current?.focus();
  }, [selected?.sessionId]);
  useEffect(() => {
    if (!selected || !previewQuery || searchMatchFocused.current) return;
    const match = dialogRef.current?.querySelector('[data-search-match]');
    if (!match) return;
    match.scrollIntoView({ block: 'center' });
    searchMatchFocused.current = true;
  }, [selected?.sessionId, previewQuery, events]);
  const groups: SessionEvent[][] = [];
  for (const event of events) {
    const last = groups.at(-1);
    if (event.toolId && last?.[0].toolId) last.push(event);
    else groups.push([event]);
  }
  const renderEvent = (event: SessionEvent, index: number) => {
    const matches = !event.toolId && !!previewQuery &&
      event.text?.replace(/\s+/gu, ' ').toLowerCase().includes(previewQuery);
    return <li key={event.id ?? index} data-search-match={matches || undefined}
      className={event.toolId ? "py-1 text-sm" : "rounded-lg border p-3 whitespace-pre-wrap break-words" + (matches ? " ring-2 ring-primary" : "")}>
          {!event.toolId && <strong className="mb-1 block text-sm">{event.kind === 'user_message_chunk' ? 'Вы' : event.kind === 'agent_message_chunk' ? 'Ассистент' : event.kind === 'file_change' ? 'Изменения файлов' : 'Инструмент'}</strong>}
          {event.toolId && <details>
            <summary>{[event.title || event.toolId, event.status].filter(Boolean).join(' · ')}</summary>
            <div>{event.text || 'Результат инструмента не сохранён.'}</div>
          </details>}
          {event.changes?.map(change => {
            const lines = change.diff.split(/\r?\n/);
            const hunk = lines.findIndex(line => line.startsWith('@@'));
            const body = hunk < 0 ? [] : lines.slice(hunk);
            return <details key={change.path}>
              <summary>{change.path} ({change.kind}) · +{body.filter(line => line.startsWith('+')).length} −{body.filter(line => line.startsWith('-')).length}</summary>
              <pre className="overflow-x-auto whitespace-pre">{change.diff}</pre>
            </details>;
          })}
          {!event.toolId && event.text && <div><HistoryText text={event.text} /></div>}
        </li>;
  };
  const targets = checked.size ? sessions.filter(s => s.cwd && checked.has(s.sessionId)) : visible;
  const scope = checked.size ? 'выбранные' : needle ? 'найденные' : 'весь профиль';
  return <section className="mx-auto w-full max-w-6xl space-y-4 p-4">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">Импорт чатов VS Code</h2>
      <button className={button} disabled={busy} title={catalogUpdatedAt && new Date(catalogUpdatedAt).toLocaleString()} onClick={() => void list()}>Обновить каталог</button>
    </header>
    <div className="flex flex-wrap items-center gap-2">
      <input className="min-w-0 flex-1 rounded-md border px-3 py-2" type="search" aria-label="Поиск чатов" placeholder="Поиск по названию или папке" value={query} onChange={e => setQuery(e.target.value)} />
      {bindingsReady && sessions.length > 1 && <button className={button} disabled={busy || !targets.length} onClick={() => void importGroup(targets)}>Импортировать {scope} ({targets.length})</button>}
    </div>
    <details className="space-y-2 rounded-md border p-3">
      <summary>Поиск по содержимому</summary>
      <form className="flex flex-wrap gap-2" onSubmit={event => {
        event.preventDefault();
        const text = contentQuery.trim();
        if (busy || !text) return;
        setContentResults(undefined);
        void run(async () => setContentResults({ query: text, ...await rpc.call('search', { query: text }) }));
      }}>
        <input className="min-w-0 flex-1 rounded-md border px-3 py-2" type="search" aria-label="Поиск по содержимому"
          placeholder="Фраза из сообщения или имя файла" value={contentQuery} maxLength={200}
          onChange={event => setContentQuery(event.target.value)} />
        <button className={button} type="submit" disabled={busy || !contentQuery.trim()}>Найти</button>
      </form>
      {contentResults && <>
        <p role="status">Совпадений для «{contentResults.query}»: {contentResults.total}
          {contentResults.total > contentResults.matches.length && ` · Показано: ${contentResults.matches.length}`}
          {!!contentResults.unreadable && ` · Не удалось прочитать: ${contentResults.unreadable}`}</p>
        <ul className="max-h-96 space-y-2 overflow-auto">
          {contentResults.matches.map(({ session, excerpt }) => <li key={session.sessionId} className="rounded border p-2">
            <button type="button" className="text-left font-medium underline" disabled={busy} onClick={event => {
              opener.current = event.currentTarget;
              void open(session, contentResults.query.replace(/\s+/gu, ' ').toLowerCase());
            }}>{session.title || 'Без названия'}</button>
            <p className="break-all text-sm text-muted-foreground">{session.cwd || 'Без папки проекта'}</p>
            <p className="break-words text-sm">{excerpt}</p>
            {!session.cwd && unassigned.some(item => item.sessionId === session.sessionId) &&
              <button type="button" className={button} disabled={busy || unassignedSelection.size >= 100} onClick={() => {
                toggleUnassigned(session.sessionId, true);
                if (!unassignedPanel.current) return;
                unassignedPanel.current.open = true;
                unassignedPanel.current.scrollIntoView({ block: 'start' });
              }}>Выбрать для импорта</button>}
          </li>)}
        </ul>
      </>}
    </details>
    {loaded && !busy && !bindingsReady && <p role="status" className="text-sm text-muted-foreground">{bindingsMessage}</p>}
    {importResult && <div className="space-y-2 rounded-md border p-3">
      <p role="status">Обработано {importResult.done} из {importResult.total} · Импортировано: {importResult.imported} · Уже в BB: {importResult.existing} · Пропущено: {importResult.skipped} · Ошибок: {importResult.failures.length}</p>
      {importResult.done < importResult.total && <progress className="w-full" aria-label="Ход импорта" value={importResult.done} max={importResult.total} />}
      {!!importResult.failures.length && <details>
        <summary>Причины ошибок импорта</summary>
        <ul>{importResult.failures.map((failure, index) => <li key={index}>{failure}</li>)}</ul>
      </details>}
      {!!failedSessions.size && <button className={button} disabled={busy || !bindingsReady} onClick={() => void importGroup(sessions, true)}>Повторить ошибки ({failedSessions.size})</button>}
    </div>}
    {busy && (!importResult || importResult.done === importResult.total) && <p role="status">Выполняется запрос…</p>}
    {error && <p role="alert">{error}</p>}
    {!!unassigned.length && <details ref={unassignedPanel} className="space-y-2 rounded-md border p-3">
      <summary>Назначить проект чатам без папки · {unassigned.length}</summary>
      <ul className="max-h-56 overflow-y-auto">
        {unassigned.map(session => <li key={session.sessionId} className="flex items-center gap-2">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={unassignedSelection.has(session.sessionId)} disabled={busy || (!unassignedSelection.has(session.sessionId) && unassignedSelection.size >= 100)}
              onChange={event => toggleUnassigned(session.sessionId, event.target.checked)} />
            {session.title || 'Без названия'}
          </label>
          <button type="button" className="underline" disabled={busy} onClick={event => {
            opener.current = event.currentTarget;
            void open(session);
          }}>История</button>
        </li>)}
      </ul>
      {!destinations && <button className={button} disabled={busy} onClick={() => void loadDestinations()}>Загрузить проекты и разделы BB</button>}
      {destinations && <div className="flex flex-wrap gap-2">
        <select aria-label="Проект BB" value={destinationProject} disabled={busy} onChange={event => {
          setDestinationProject(event.target.value);
          setDestinationWorkspace('');
        }}>
          <option value="">Выберите проект BB</option>
          {destinations.projects.filter(project => destinations.workspaces.some(item => item.projectId === project.id))
            .map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <select aria-label="Рабочая папка BB" value={destinationWorkspace} disabled={busy || !destinationProject}
          onChange={event => setDestinationWorkspace(event.target.value)}>
          <option value="">Выберите рабочую папку</option>
          {destinations.workspaces.filter(item => item.projectId === destinationProject)
            .map(item => <option key={item.id} value={item.id}>{item.path}</option>)}
        </select>
        <select aria-label="Раздел BB" value={destinationSection} disabled={busy}
          onChange={event => setDestinationSection(event.target.value)}>
          <option value="">Выберите раздел BB</option>
          {destinations.sections.map(section => <option key={section.id} value={section.id}>{section.name}</option>)}
        </select>
        <button className={button} disabled={busy || !bindingsReady || !destinationWorkspace || !destinationSection || !unassignedSelection.size}
          onClick={() => void placeUnassigned()}>Импортировать ({unassignedSelection.size})</button>
        {!destinations.workspaces.length && <p>У проектов BB нет доступных рабочих папок с уникальным путём.</p>}
        {!destinations.sections.length && <p>Создайте раздел в BB и обновите список.</p>}
        <button className={button} disabled={busy} onClick={() => void loadDestinations()}>Обновить список</button>
      </div>}
      {placement && <div role="status">
        <p>Размещено в разделе: {placement.completed} · Ошибок: {placement.errors.length}</p>
        <ul>{placement.errors.map((message, index) => <li key={index}>{message}</li>)}</ul>
      </div>}
    </details>}
    {!!withoutFolder.length && <details className="rounded-md border p-3">
      <summary>Без папки проекта · {withoutFolder.length}</summary>
      <p>У этих чатов нет сохранённого пути к папке. Для импорта в BB нужна папка проекта.</p>
      <ul className="max-h-48 overflow-y-auto">{withoutFolder.map(item => <li key={item.sessionId}><code className="select-all break-all">{item.sessionId}</code></li>)}</ul>
    </details>}
    {!!otherProblems.length && <details className="rounded-md border p-3">
      <summary>Другие проблемы каталога · {otherProblems.length}</summary>
      <ul>{otherProblems.map(item => <li key={item.sessionId}>{item.message} · <code className="select-all break-all">{item.sessionId}</code></li>)}</ul>
    </details>}
    {loaded && !sessions.length && <p>No saved VS Code sessions found.</p>}
    {loaded && !!needle && !visible.length && <p>В чатах с папкой совпадений нет.</p>}
    <div>
    <div className="space-y-3">
    {[...new Set(visible.map(session => session.cwd))].map(cwd => {
      const pathParts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/);
      const folderName = pathParts.at(-1) || cwd;
      const parentPath = pathParts.slice(0, -1).join('\\');
      const total = sessions.filter(s => s.cwd === cwd).length;
      const firstImports = bindingsReady ? sessions.filter(s => s.cwd === cwd && !bindings.has(bindingKey(s))).length : undefined;
      return <details open key={cwd} className="space-y-2">
      <summary title={cwd} className="cursor-pointer py-2"><strong>{folderName}</strong> <span className="text-sm text-muted-foreground">· {total}{bindingsReady && firstImports ? ` · новых: ${firstImports}` : ''}</span>{parentPath && <small className="block text-muted-foreground">{parentPath}</small>}</summary>
      
      <div className="overflow-x-auto rounded-md border">
        <table style={{ minWidth: 500 }} className="w-full table-fixed text-left text-sm" aria-label={'Чаты папки ' + cwd}>
          <colgroup>
            {bindingsReady && sessions.length > 1 && <col style={{width: 50}} />}
            <col /><col style={{width: 106}} />
            {bindingsReady && <col style={{width: 110}} />}
            <col style={{width: 160}} />
          </colgroup>
          <thead className="bg-muted text-muted-foreground">
            <tr>{[...(bindingsReady && sessions.length > 1 ? ['Выбор'] : []), 'Чат', 'Обновлён', ...(bindingsReady ? ['Состояние'] : []), 'Действие'].map(label =>
              <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>)}</tr>
          </thead>
          <tbody>{visible.filter(session => session.cwd === cwd).map(session => {
            const binding = bindings.get(bindingKey(session));
            const status = session._meta?.active ? 'Ответ сохраняется' : failedSessions.has(session.sessionId)
              ? 'Ошибка импорта' : !bindingsReady ? 'Нет данных' : !binding ? 'Новый' : binding.deletedAt == null ? 'Уже в BB' : 'Удалён из BB';
            return <tr key={session.sessionId} className={selected?.sessionId === session.sessionId ? 'border-t bg-muted' : 'border-t hover:bg-muted/50'}>
              {bindingsReady && sessions.length > 1 && <td className="px-3 py-2"><input type="checkbox" aria-label={'Выбрать ' + (session.title || session.sessionId)} checked={checked.has(session.sessionId)} onChange={e => {
          const enabled = e.target.checked;
          setChecked(previous => {
            const next = new Set(previous);
            if (enabled) next.add(session.sessionId); else next.delete(session.sessionId);
            return next;
          });
        }} /></td>}
              <th scope="row" className="px-3 py-2 font-medium">
                <button title={session.title} style={{display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere'}} className="text-left hover:underline" disabled={busy} aria-pressed={selected?.sessionId === session.sessionId} onClick={e => { opener.current = e.currentTarget; void open(session); }}>{session.title || 'Без названия'}</button>
                {session._meta?.archived && <small className="block text-muted-foreground">Архив</small>}
              </th>
              <td className="px-3 py-2 text-muted-foreground">{session.updatedAt ? <time dateTime={session.updatedAt}>{new Date(session.updatedAt).toLocaleDateString()}</time> : '—'}</td>
              {bindingsReady && <td className="px-3 py-2">{status}</td>}
              <td className="px-3 py-2">{session._meta?.active ? 'Ожидает сохранения в VS Code' : sessionAction(session)}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      {bindingsReady && <details><summary>Действия с папкой</summary>
      <button className={button} disabled={busy || !bindingsReady} title={`Импортировать ${sessions.filter(s => s.cwd === cwd).length} чатов из ${cwd}`} onClick={() => void importGroup(sessions.filter(s => s.cwd === cwd))}>Импортировать папку ({total})</button>
      <label className="flex items-center gap-2">
        <input type="checkbox" disabled={busy || !bindingsReady}
          checked={folders.includes(cwd.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase())}
          onChange={event => {
            const enabled = event.target.checked;
            void run(async () => setFolders((await rpc.call('setFolderConfig', { cwd, enabled })).folders));
          }} />
        Автоматически импортировать новые чаты этой папки
      </label>
      </details>}
    </details>;
    })}
    </div>
    {selected && <dialog ref={dialogRef} aria-labelledby="vsc-preview-title" onClose={() => setSelected(undefined)}
      className="m-auto rounded-xl border bg-background text-foreground shadow-xl backdrop:bg-black/60"
      style={{width: 'min(820px, 96vw)', maxHeight: '92dvh', padding: 0}}>
      <div className="space-y-4 p-4 sm:p-6">
        <header className="flex items-center justify-between gap-3">
          <h3 id="vsc-preview-title" className="text-lg font-semibold">История чата</h3>
          <button autoFocus className={button} onClick={() => dialogRef.current?.close()}>Закрыть</button>
        </header>
        <details className="rounded-lg border px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium">Сведения о чате · {selected.cwd.split(/[\\/]/).filter(Boolean).at(-1) || 'Без папки проекта'}</summary>
          <p className="mt-2 break-words">{selected.title || 'Без названия'}</p>
          {selected._meta?.modelId && <p>Модель · {selected._meta.modelId}</p>}
          {selected._meta?.createdAt && <p>Создан · {new Date(selected._meta.createdAt).toLocaleString()}</p>}
          {selected.updatedAt && <p>Обновлён · {new Date(selected.updatedAt).toLocaleString()}</p>}
        </details>
        <div className="flex flex-wrap items-center gap-2">
          {selected.cwd && sessionAction(selected, pendingReply || !events.length)}
          <button className={button} disabled={busy} onClick={() => void refreshPreview(selected)}>Обновить историю</button>
        </div>
        {chatLinks(selected)}
        {error && <p role="alert">{error}</p>}
        <ol className="space-y-2 overflow-y-auto" style={{maxHeight: '48dvh'}} aria-label="Сообщения">
          {groups.map((group, index) => group[0].toolId ? <li key={group[0].id ?? index}>
            <details className="rounded-md bg-muted px-3 py-2 text-sm"><summary className="cursor-pointer">Вызовы инструментов · {group.length}</summary>
              <ul>{group.map(renderEvent)}</ul>
            </details>
          </li> : renderEvent(group[0], index))}
        </ol>
      {pendingReply && <p role="status">VS Code готовит ответ…</p>}
      {selected.cwd && <form className="space-y-2" onSubmit={event => {
        event.preventDefault();
        if (busy || pendingReply || !prompt.trim()) return;
        const text = prompt.trim();
        void run(async () => {
          const reply = await rpc.call('continue', { sessionId: selected.sessionId, text });
          setEvents(previous => [...previous, { kind: 'user_message_chunk', text }, ...mergeReply(reply.events)]);
          setPrompt('');
          if (reply.stopReason !== 'end_turn') setError('VS Code ended the turn with status ' + reply.stopReason);
        });
      }}>
        <label className="block" htmlFor="vscode-session-reply">Ответить в исходном чате</label>
        <textarea id="vscode-session-reply" className="block w-full border rounded p-2"
          value={prompt} maxLength={8192} disabled={busy} onChange={event => setPrompt(event.target.value)} />
        <p>Запросы на выполнение инструментов появятся в VS Code.</p>
        <button className={button} type="submit" disabled={busy || pendingReply || !prompt.trim()}>Отправить в VS Code</button>
      </form>}
      </div>
    </dialog>}
    </div>
    <details><summary>Синхронизация истории</summary>
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={autoSync} disabled={busy} onChange={event => {
        const enabled = event.target.checked;
        setAutoSync(enabled);
        void run(async () => {
          try {
            const result = await rpc.call('setSyncConfig', { enabled });
            setAutoSync(result.enabled);
          } catch (cause) {
            setAutoSync(!enabled);
            throw cause;
          }
        });
      }} />
      Обновлять историю импортированных чатов
    </label>
    {autoSync && <div role="status" className="space-y-1">
      <p>{syncStatus?.error || (syncStatus?.running ? 'Синхронизация…' :
        syncStatus?.lastChecked ? 'Последняя проверка: ' + new Date(syncStatus.lastChecked).toLocaleTimeString() : 'Ожидание синхронизации…')}</p>
      {!!syncChanges.length && <details>
        <summary>Обновлено чатов: {syncChanges.filter(chat => chat.synced > 0).length} · Ошибок: {syncChanges.filter(chat => chat.error).length}</summary>
        <ul>{syncChanges.map(chat => <li key={chat.sessionId}>{chat.title}: {chat.error || `Добавлено реплик: ${chat.synced}`}</li>)}</ul>
      </details>}
    </div>}
    </details>
  </section>;
}

function CatalogLink() {
  const navigate = useBbNavigate();
  return <button className={button} onClick={() => navigate.toPluginPanel('import')}>Открыть каталог чатов</button>;
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: 'catalog', title: 'Чаты VS Code', icon: 'Clock', path: 'import', component: Catalog });
  app.slots.settingsSection({ id: 'vscode-sessions', component: CatalogLink });
});
