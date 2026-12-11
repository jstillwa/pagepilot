import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  AgentSessionStore,
  SESSION_CHECKPOINT_PREFIX,
  type SessionCheckpoint,
  type SessionIndexedDbAdapter,
} from '../src/agent/session-store';

function createInMemoryIdbAdapter(): {
  adapter: SessionIndexedDbAdapter;
  store: Map<string, SessionCheckpoint>;
  putSpy: ReturnType<typeof vi.fn>;
  deleteSpy: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, SessionCheckpoint>();
  const putSpy = vi.fn(async (cp: SessionCheckpoint) => {
    store.set(cp.sessionId, structuredClone(cp));
  });
  const deleteSpy = vi.fn(async (sessionId: string) => {
    store.delete(sessionId);
  });

  const adapter: SessionIndexedDbAdapter = {
    put: putSpy,
    get: async (sessionId) => {
      const found = store.get(sessionId);
      return found ? structuredClone(found) : null;
    },
    delete: deleteSpy,
    getAll: async () =>
      Array.from(store.values()).map((c) => structuredClone(c)),
  };

  return { adapter, store, putSpy, deleteSpy };
}

function makeCheckpoint(
  overrides: Partial<SessionCheckpoint> = {},
): SessionCheckpoint {
  return {
    sessionId: 'sess-1',
    goal: 'Inspect dashboard',
    mode: 'read',
    status: 'running',
    attachedTabIds: [10],
    activeTabId: 10,
    hasIncognitoTab: false,
    turnCount: 1,
    consecutiveErrors: 0,
    noEffectByRef: {},
    messages: [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'USER GOAL (IMMUTABLE):\nInspect dashboard' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'read_page', argumentsJson: '{}' }],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        toolName: 'read_page',
        content: '{"url":"https://app.example/?token=supersecret"}',
      },
    ],
    messageTurns: [0, 0, 1, 1],
    receipts: [
      {
        id: 'c1',
        turn: 1,
        tool: 'read_page',
        tabId: 10,
        ok: true,
        summary: 'Read https://app.example/?token=supersecret',
        timestamp: 1000,
      },
    ],
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('WS-6 AgentSessionStore (INV-006, INV-007, INV-008)', () => {
  let localSetSpy: ReturnType<typeof vi.spyOn>;
  let syncSetSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fakeBrowser.reset();
    localSetSpy = vi.spyOn(fakeBrowser.storage.local, 'set');
    syncSetSpy = vi.spyOn(fakeBrowser.storage.sync, 'set');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(syncSetSpy).not.toHaveBeenCalled();
  });

  it('checkpoints immediately to storage.session + IndexedDB with redaction and restores across reload', async () => {
    const idb = createInMemoryIdbAdapter();
    const store1 = new AgentSessionStore({ indexedDb: idb.adapter });

    const saveRes = await store1.saveCheckpoint(makeCheckpoint());
    expect(saveRes).toEqual({
      persisted: true,
      suppressed: false,
      writtenToSessionStorage: true,
      writtenToIndexedDb: true,
    });
    expect(idb.putSpy).toHaveBeenCalledTimes(1);

    // Secrets in URLs/messages/receipts are redacted before persistence (INV-007)
    const sessionDump = await fakeBrowser.storage.session.get(null);
    const persisted = sessionDump[
      `${SESSION_CHECKPOINT_PREFIX}sess-1`
    ] as SessionCheckpoint;
    expect(JSON.stringify(persisted)).not.toContain('supersecret');
    expect(JSON.stringify(idb.store.get('sess-1'))).not.toContain(
      'supersecret',
    );

    // Fresh store instance restores from storage.session
    const store2 = new AgentSessionStore({ indexedDb: idb.adapter });
    const loadedFromSession = await store2.loadCheckpoint('sess-1');
    expect(loadedFromSession?.turnCount).toBe(1);
    expect(loadedFromSession?.receipts).toHaveLength(1);

    // If storage.session is cleared (browser restart), fresh store falls back to IndexedDB
    await fakeBrowser.storage.session.clear();
    const store3 = new AgentSessionStore({ indexedDb: idb.adapter });
    const loadedFromIdb = await store3.loadCheckpoint('sess-1');
    expect(loadedFromIdb?.sessionId).toBe('sess-1');
    expect(loadedFromIdb?.goal).toBe('Inspect dashboard');
  });

  it('suppresses storage.session and IndexedDB writes completely when hasIncognitoTab === true and purges prior history', async () => {
    const idb = createInMemoryIdbAdapter();
    const sessionSetSpy = vi.spyOn(fakeBrowser.storage.session, 'set');
    const store = new AgentSessionStore({ indexedDb: idb.adapter });

    // 1. Fresh incognito session -> zero persistent or session writes
    const res1 = await store.saveCheckpoint(
      makeCheckpoint({ sessionId: 'incog-1', hasIncognitoTab: true }),
    );
    expect(res1).toEqual({
      persisted: false,
      suppressed: true,
      writtenToSessionStorage: false,
      writtenToIndexedDb: false,
    });
    expect(sessionSetSpy).not.toHaveBeenCalled();
    expect(idb.putSpy).not.toHaveBeenCalled();
    expect(idb.store.size).toBe(0);
    expect(await fakeBrowser.storage.session.get(null)).toEqual({});

    // 2. Non-incognito session later attaching an incognito tab purges prior records
    await store.saveCheckpoint(
      makeCheckpoint({ sessionId: 'sess-upgrade', hasIncognitoTab: false }),
    );
    expect(idb.store.has('sess-upgrade')).toBe(true);

    sessionSetSpy.mockClear();
    idb.putSpy.mockClear();

    const res2 = await store.saveCheckpoint(
      makeCheckpoint({ sessionId: 'sess-upgrade', hasIncognitoTab: true }),
    );
    expect(res2.suppressed).toBe(true);
    expect(sessionSetSpy).not.toHaveBeenCalled();
    expect(idb.putSpy).not.toHaveBeenCalled();
    expect(idb.store.has('sess-upgrade')).toBe(false);
    const sessionDump = await fakeBrowser.storage.session.get(null);
    expect(
      sessionDump[`${SESSION_CHECKPOINT_PREFIX}sess-upgrade`],
    ).toBeUndefined();
  });

  it('cleans up writeQueues, serializes reads with writes, memoizes setAccessLevel, preserves sessionId/promptNonce, and finds getLatestResumableCheckpoint', async () => {
    const idb = createInMemoryIdbAdapter();
    const setAccessLevelSpy = vi.fn(async () => {});
    (
      fakeBrowser.storage.session as unknown as {
        setAccessLevel?: typeof setAccessLevelSpy;
      }
    ).setAccessLevel = setAccessLevelSpy;

    const store = new AgentSessionStore({ indexedDb: idb.adapter });

    // 1. Memoized setAccessLevel + sessionId / promptNonce redaction exclusion
    const luhnLikeNonce = '4111111111111111abcdef0123456789';
    await store.saveCheckpoint(
      makeCheckpoint({
        sessionId: 'sessionid-alpha',
        promptNonce: luhnLikeNonce,
        status: 'paused',
        updatedAt: 1000,
      }),
    );
    await store.saveCheckpoint(
      makeCheckpoint({
        sessionId: 'sess-confirm',
        status: 'awaiting_confirmation',
        updatedAt: 3000,
      }),
    );
    await store.saveCheckpoint(
      makeCheckpoint({
        sessionId: 'sess-done',
        status: 'completed',
        updatedAt: 5000,
      }),
    );
    await store.saveCheckpoint(
      makeCheckpoint({
        sessionId: 'sess-incog-running',
        hasIncognitoTab: true,
        status: 'running',
        updatedAt: 9000,
      }),
    );

    expect(setAccessLevelSpy).toHaveBeenCalledTimes(1);

    const alpha = await store.loadCheckpoint('sessionid-alpha');
    expect(alpha?.sessionId).toBe('sessionid-alpha');
    expect(alpha?.promptNonce).toBe(luhnLikeNonce);

    // 2. getLatestResumableCheckpoint skips completed and incognito checkpoints
    const resumable = await store.getLatestResumableCheckpoint();
    expect(resumable?.sessionId).toBe('sess-confirm');

    // 3. Serialized reads wait for in-flight incognito purge
    await store.saveCheckpoint(
      makeCheckpoint({ sessionId: 'sess-race', hasIncognitoTab: false }),
    );
    const upgradePromise = store.saveCheckpoint(
      makeCheckpoint({ sessionId: 'sess-race', hasIncognitoTab: true }),
    );
    const readDuringUpgrade = store.loadCheckpoint('sess-race');
    const [upgradeRes, loadedAfterUpgrade] = await Promise.all([
      upgradePromise,
      readDuringUpgrade,
    ]);
    expect(upgradeRes.suppressed).toBe(true);
    expect(loadedAfterUpgrade?.hasIncognitoTab).toBe(true);
    expect(idb.store.has('sess-race')).toBe(false);

    // 4. writeQueues cleans up all settled entries
    await store.deleteCheckpoint('sessionid-alpha');
    const queues = (
      store as unknown as { writeQueues: Map<string, Promise<void>> }
    ).writeQueues;
    expect(queues.size).toBe(0);
  });
});
