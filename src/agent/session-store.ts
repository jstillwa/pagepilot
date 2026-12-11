import { browser } from 'wxt/browser';
import type { AgentMode, CompiledToolName } from '../driver/types';
import type { LlmMessage } from '../llm/types';
import { redactLogPayload, redactReceipt } from '../safety/redactor';
import type { StorageAreaLike } from '../vault/vault-store';

export const SESSION_CHECKPOINT_PREFIX = 'byok_agent_checkpoint_';
export const SESSION_INDEXED_DB_NAME = 'byok-agent-sessions';
export const SESSION_INDEXED_DB_STORE = 'checkpoints';

export type AgentRunStatus =
  | 'idle'
  | 'running'
  | 'awaiting_confirmation'
  | 'awaiting_takeover'
  | 'awaiting_user_input'
  | 'paused'
  | 'completed'
  | 'aborted'
  | 'error';

export interface CheckpointToolReceipt {
  readonly id: string;
  readonly turn: number;
  readonly tool: CompiledToolName;
  readonly tabId?: number;
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: unknown;
  readonly errorCode?: string;
  readonly timestamp: number;
}

export interface SessionCheckpoint {
  readonly sessionId: string;
  readonly goal: string;
  readonly mode: AgentMode;
  readonly status: AgentRunStatus;
  readonly attachedTabIds: readonly number[];
  readonly activeTabId?: number;
  readonly hasIncognitoTab: boolean;
  readonly turnCount: number;
  readonly consecutiveErrors: number;
  readonly noEffectByRef: Readonly<Record<string, number>>;
  readonly messages: readonly LlmMessage[];
  readonly messageTurns: readonly number[];
  readonly receipts: readonly CheckpointToolReceipt[];
  readonly promptNonce?: string;
  readonly stopReason?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SaveCheckpointResult {
  readonly persisted: boolean;
  readonly suppressed: boolean;
  readonly writtenToSessionStorage: boolean;
  readonly writtenToIndexedDb: boolean;
}

export interface SessionIndexedDbAdapter {
  put(checkpoint: SessionCheckpoint): Promise<void>;
  get(sessionId: string): Promise<SessionCheckpoint | null>;
  delete(sessionId: string): Promise<void>;
  getAll(): Promise<SessionCheckpoint[]>;
}

export interface AgentSessionStoreDependencies {
  sessionStorage?: StorageAreaLike;
  indexedDb?: SessionIndexedDbAdapter | null;
  idbFactory?: IDBFactory;
}

function getStorageKey(sessionId: string): string {
  return `${SESSION_CHECKPOINT_PREFIX}${sessionId}`;
}

function assertValidSessionId(sessionId: string): void {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new Error('sessionId must be a non-empty string.');
  }
}

function redactCheckpoint(checkpoint: SessionCheckpoint): SessionCheckpoint {
  const sanitizedMessages = checkpoint.messages.map((msg) =>
    redactLogPayload(msg),
  );
  const sanitizedReceipts = checkpoint.receipts.map((receipt) =>
    redactReceipt(receipt),
  );
  const sanitizedMeta = redactLogPayload({
    goal: checkpoint.goal,
    mode: checkpoint.mode,
    status: checkpoint.status,
    attachedTabIds: [...checkpoint.attachedTabIds],
    ...(checkpoint.activeTabId !== undefined
      ? { activeTabId: checkpoint.activeTabId }
      : {}),
    hasIncognitoTab: checkpoint.hasIncognitoTab,
    turnCount: checkpoint.turnCount,
    consecutiveErrors: checkpoint.consecutiveErrors,
    noEffectByRef: { ...checkpoint.noEffectByRef },
    messageTurns: [...checkpoint.messageTurns],
    ...(checkpoint.stopReason !== undefined
      ? { stopReason: checkpoint.stopReason }
      : {}),
    createdAt: checkpoint.createdAt,
    updatedAt: checkpoint.updatedAt,
  });
  return {
    ...sanitizedMeta,
    sessionId: checkpoint.sessionId,
    ...(checkpoint.promptNonce !== undefined
      ? { promptNonce: checkpoint.promptNonce }
      : {}),
    messages: sanitizedMessages,
    receipts: sanitizedReceipts,
  };
}

function isSessionCheckpoint(value: unknown): value is SessionCheckpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.sessionId === 'string' &&
    typeof obj.goal === 'string' &&
    (obj.mode === 'read' || obj.mode === 'act') &&
    Array.isArray(obj.messages) &&
    Array.isArray(obj.receipts)
  );
}

async function applyTrustedContextsAccessLevel(
  area: Pick<StorageAreaLike, 'setAccessLevel'> | undefined,
): Promise<void> {
  if (!area || typeof area.setAccessLevel !== 'function') {
    return;
  }
  try {
    await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // Ignore when setAccessLevel is unavailable in the host environment.
  }
}

export function createBrowserIndexedDbAdapter(
  factory: IDBFactory,
  dbName = SESSION_INDEXED_DB_NAME,
  storeName = SESSION_INDEXED_DB_STORE,
): SessionIndexedDbAdapter {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'sessionId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error ?? new Error('Failed to open IndexedDB.'));
      };
    });
    return dbPromise;
  };

  return {
    async put(checkpoint: SessionCheckpoint): Promise<void> {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(checkpoint);
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(tx.error ?? new Error('IndexedDB put failed.'));
        tx.onabort = () =>
          reject(tx.error ?? new Error('IndexedDB put aborted.'));
      });
    },

    async get(sessionId: string): Promise<SessionCheckpoint | null> {
      const db = await openDb();
      return new Promise<SessionCheckpoint | null>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(sessionId);
        req.onsuccess = () => {
          const val = req.result;
          resolve(isSessionCheckpoint(val) ? val : null);
        };
        req.onerror = () =>
          reject(req.error ?? new Error('IndexedDB get failed.'));
      });
    },

    async delete(sessionId: string): Promise<void> {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(sessionId);
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
          reject(tx.error ?? new Error('IndexedDB delete failed.'));
        tx.onabort = () =>
          reject(tx.error ?? new Error('IndexedDB delete aborted.'));
      });
    },

    async getAll(): Promise<SessionCheckpoint[]> {
      const db = await openDb();
      return new Promise<SessionCheckpoint[]>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => {
          const raw = Array.isArray(req.result) ? req.result : [];
          resolve(raw.filter(isSessionCheckpoint));
        };
        req.onerror = () =>
          reject(req.error ?? new Error('IndexedDB getAll failed.'));
      });
    },
  };
}

export class AgentSessionStore {
  private readonly sessionStorage: StorageAreaLike;
  private readonly indexedDb: SessionIndexedDbAdapter | null;
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  private readonly memoryOnlySessions = new Map<string, SessionCheckpoint>();

  constructor(deps: AgentSessionStoreDependencies = {}) {
    this.sessionStorage = deps.sessionStorage ?? browser.storage.session;
    if (deps.indexedDb !== undefined) {
      this.indexedDb = deps.indexedDb;
    } else {
      const idb = deps.idbFactory ?? globalThis.indexedDB;
      this.indexedDb =
        idb && typeof idb.open === 'function'
          ? createBrowserIndexedDbAdapter(idb)
          : null;
    }
  }

  private enqueue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.writeQueues.set(sessionId, tail);
    return next;
  }

  /**
   * Immediately checkpoints a session to storage.session + IndexedDB.
   * When hasIncognitoTab === true (INV-006), all persistence is suppressed
   * completely and any previously persisted checkpoint for that sessionId is purged.
   */
  async saveCheckpoint(
    checkpoint: SessionCheckpoint,
  ): Promise<SaveCheckpointResult> {
    assertValidSessionId(checkpoint.sessionId);

    return this.enqueue(checkpoint.sessionId, async () => {
      const sanitized = redactCheckpoint(checkpoint);

      if (sanitized.hasIncognitoTab) {
        this.memoryOnlySessions.set(sanitized.sessionId, sanitized);
        await this.purgePersisted(sanitized.sessionId);
        return {
          persisted: false,
          suppressed: true,
          writtenToSessionStorage: false,
          writtenToIndexedDb: false,
        };
      }

      this.memoryOnlySessions.delete(sanitized.sessionId);

      await applyTrustedContextsAccessLevel(this.sessionStorage);
      await this.sessionStorage.set({
        [getStorageKey(sanitized.sessionId)]: sanitized,
      });

      let writtenToIndexedDb = false;
      if (this.indexedDb) {
        await this.indexedDb.put(sanitized);
        writtenToIndexedDb = true;
      }

      return {
        persisted: true,
        suppressed: false,
        writtenToSessionStorage: true,
        writtenToIndexedDb,
      };
    });
  }

  private async purgePersisted(sessionId: string): Promise<void> {
    await this.sessionStorage.remove(getStorageKey(sessionId)).catch(() => {});
    if (this.indexedDb) {
      await this.indexedDb.delete(sessionId).catch(() => {});
    }
  }

  async loadCheckpoint(sessionId: string): Promise<SessionCheckpoint | null> {
    assertValidSessionId(sessionId);

    const inMemory = this.memoryOnlySessions.get(sessionId);
    if (inMemory) {
      return structuredClone(inMemory);
    }

    const key = getStorageKey(sessionId);
    const sessionRes = await this.sessionStorage.get(key);
    const fromSession = sessionRes[key];
    if (isSessionCheckpoint(fromSession)) {
      if (fromSession.hasIncognitoTab) {
        await this.purgePersisted(sessionId);
        return null;
      }
      return structuredClone(fromSession);
    }

    if (this.indexedDb) {
      const fromIdb = await this.indexedDb.get(sessionId);
      if (fromIdb) {
        if (fromIdb.hasIncognitoTab) {
          await this.purgePersisted(sessionId);
          return null;
        }
        return structuredClone(fromIdb);
      }
    }

    return null;
  }

  async listCheckpoints(): Promise<SessionCheckpoint[]> {
    const byId = new Map<string, SessionCheckpoint>();

    const allSession = await this.sessionStorage.get(null);
    for (const [key, val] of Object.entries(allSession)) {
      if (
        key.startsWith(SESSION_CHECKPOINT_PREFIX) &&
        isSessionCheckpoint(val) &&
        !val.hasIncognitoTab
      ) {
        byId.set(val.sessionId, val);
      }
    }

    if (this.indexedDb) {
      const allIdb = await this.indexedDb.getAll();
      for (const cp of allIdb) {
        if (cp.hasIncognitoTab) continue;
        const existing = byId.get(cp.sessionId);
        if (!existing || cp.updatedAt > existing.updatedAt) {
          byId.set(cp.sessionId, cp);
        }
      }
    }

    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async deleteCheckpoint(sessionId: string): Promise<void> {
    assertValidSessionId(sessionId);
    return this.enqueue(sessionId, async () => {
      this.memoryOnlySessions.delete(sessionId);
      await this.purgePersisted(sessionId);
    });
  }
}
