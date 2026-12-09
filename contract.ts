import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const sessionId = z.string().regex(/^vscode-chat-session:\/\/local\/[a-zA-Z0-9_-]+$/);
const session = z.object({
  sessionId,
  cwd: z.string(),
  title: z.string().nullish(),
  updatedAt: z.string().nullish(),
  _meta: z.object({
    createdAt: z.string().optional(),
    modelId: z.string().optional(),
    archived: z.boolean().optional(),
    active: z.boolean().optional(),
    responseState: z.number().optional(),
  }).nullish(),
});
export type Session = z.infer<typeof session>;
const events = z.array(z.object({
  kind: z.enum(['user_message_chunk', 'agent_message_chunk', 'reasoning_chunk', 'progress_chunk', 'notification', 'tool_call', 'tool_call_update', 'file_change']),
  severity: z.enum(['info', 'warning', 'error']).optional(),
  text: z.string().optional(),
  toolId: z.string().optional(),
  title: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  id: z.string().optional(),
  changes: z.array(z.object({ path: z.string(), kind: z.enum(['add', 'update', 'delete']), diff: z.string() })).optional(),
}));
export type SessionEvent = z.infer<typeof events>[number];

export const contract = defineRpcContract({
  nativeBindings: {
    input: z.object({}),
    output: z.object({ bindings: z.array(z.object({ sessionId, cwd: z.string(), threadId: z.string(), deletedAt: z.number().nullable() })) }),
  },
  nativeImport: {
    input: z.object({ sessionId, reimport: z.boolean().optional(), projectId: z.string().min(1).optional(), sectionId: z.string().min(1).optional() }),
    output: z.object({ threadId: z.string(), cwd: z.string(), created: z.boolean() }),
  },
  nativeSyncStatus: {
    input: z.object({}),
    output: z.object({ enabled: z.boolean(), running: z.boolean(), lastChecked: z.string().nullable(), error: z.string().nullable(),
      chats: z.array(z.object({ sessionId, title: z.string(), synced: z.number(), error: z.string().nullable() })) }),
  },
  folderConfig: { input: z.object({}), output: z.object({ folders: z.array(z.string()) }) },
  setFolderConfig: { input: z.object({ cwd: z.string().min(1), enabled: z.boolean() }), output: z.object({ folders: z.array(z.string()) }) },
  folderCandidates: { input: z.object({}), output: z.object({ sessions: z.array(session) }) },
  syncConfig: { input: z.object({}), output: z.object({ enabled: z.boolean(), workspace: z.string() }) },
  setSyncConfig: { input: z.object({ enabled: z.boolean() }), output: z.object({ enabled: z.boolean() }) },
  list: {
    input: z.object({ cursor: z.string().max(256).optional() }),
    output: z.object({
      sessions: z.array(session),
      nextCursor: z.string().nullish(),
      problems: z.array(z.object({ sessionId, message: z.string() })).optional(),
    }),
  },
  history: { input: z.object({ sessionId }), output: z.object({ events, pending: z.boolean() }) },
  assignImport: {
    input: z.object({
      sessionIds: z.array(sessionId).min(1).max(100),
      cwd: z.string().regex(/^[A-Za-z]:[\\/]/).max(2048),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  search: {
    input: z.object({ query: z.string().trim().min(1).max(200) }),
    output: z.object({
      matches: z.array(z.object({ session, excerpt: z.string() })).max(50),
      total: z.number().int().nonnegative(),
      unreadable: z.number().int().nonnegative(),
    }),
  },
  importSnapshot: {
    input: z.object({ sessionId }),
    output: z.object({ events, pending: z.boolean(), cwd: z.string(), title: z.string() }),
  },
  continue: {
    input: z.object({ sessionId, text: z.string().trim().min(1).max(8192) }),
    output: z.object({ events, stopReason: z.string() }),
  },
});
