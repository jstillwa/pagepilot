import { browser } from 'wxt/browser';
import type { AgentMode, CompiledToolName } from '../driver/types';
import type { LlmMessage } from '../llm/types';
import { redactLogPayload, redactReceipt } from '../safety/redactor';
import { isNonEmptyString, isPlainObject } from '../shared/guards';
import {
  applyTrustedContextsAccessLevel,
  type StorageAreaLike,
} from '../vault/storage-access';

export const SESSION_CHECKPOINT_PREFIX = 'byok_agent_checkpoint_';
const SESSION_INDEXED_DB_NAME = 'byok-agent-sessions';
const SESSION_INDEXED_DB_STORE = 'checkpoints';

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

const RESUMABLE_STATUSES: ReadonlySet<AgentRunStatus> = new Set([
  'running',
  'paused',
  'awaiting_confirmation',
  'awaiting_takeover',
  'awaiting_user_input',
]);

export interface CheckpointToolReceipt {
  readonly id: string;
  readonly turn: number;
  readonly tool: CompiledToolName | (string & {});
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
  readonly indexedDb?: SessionIndexedDbAdapter | null;
}

function getStorageKey(sessionId: string): string {
  return `${SESSION_CHECKPOINT_PREFIX}${sessionId}`;
}

function assertValidSessionId(sessionId: string): void {
  if (!isNonEmptyString(sessionId)) {
    throw new Error('sessionId must be a non-empty string.');
  }
}

function redactCheckpoint(cp: SessionCheckpoint): SessionCheckpoint {
  const sanitizedMessages = cp.messages.map((msg) => redactLogPayload(msg));
  const sanitizedReceipts = cp.receipts.map((rcpt) => redactReceipt(rcpt));
  const sanitizedMeta = redactLogPayload({
    goal: cp.goal,
    mode: cp.mode,
    status: cp.status,
    attachedTabIds: [...cp.attachedTabIds],
    ...(cp.activeTabId !== undefined ? { activeTabId: cp.activeTabId } : {}),
    hasIncognitoTab: cp.hasIncognitoTab,
    turnCount: cp.turnCount,
    consecutiveErrors: cp.consecutiveErrors,
    noEffectByRef: { ...cp.noEffectByRef },
    messageTurns: [...cp.messageTurns],
    ...(cp.stopReason !== undefined ? { stopReason: cp.stopReason } : {}),
    createdAt: cp.createdAt,
    updatedAt: cp.updatedAt,
  });
  return {
    ...sanitizedMeta,
    sessionId: cp.sessionId,
    ...(cp.promptNonce !== undefined ? { promptNonce: cp.promptNonce } : {}),
    messages: sanitizedMessages,
    receipts: sanitizedReceipts,
  };
}

function isSessionCheckpoint(value: unknown): value is SessionCheckpoint {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.sessionId === 'string' &&
    typeof value.goal === 'string' &&
    (value.mode === 'read' || value.mode === 'act') &&
    Array.isArray(value.messages) &&
    Array.isArray(value.receipts)
  );
}

function createBrowserIndexedDbAdapter(
  factory: IDBFactory,
): SessionIndexedDbAdapter {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(SESSION_INDEXED_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SESSION_INDEXED_DB_STORE)) {
          db.createObjectStore(SESSION_INDEXED_DB_STORE, {
            keyPath: 'sessionId',
          });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error('Failed to open IndexedDB.'));
      };
    });
    return dbPromise;
  };

  const runTx = async <T>(
    mode: IDBTransactionMode,
    label: string,
    op: (store: IDBObjectStore) => IDBRequest | undefined,
    mapResult?: (val: unknown) => T,
  ): Promise<T> => {
    const db = await openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(SESSION_INDEXED_DB_STORE, mode);
      const req = op(tx.objectStore(SESSION_INDEXED_DB_STORE));
      if (mode === 'readonly' && req) {
        req.onsuccess = () =>
          resolve(mapResult ? mapResult(req.result) : (req.result as T));
        req.onerror = () =>
          reject(req.error ?? new Error(`IndexedDB ${label} failed.`));
      } else {
        tx.oncomplete = () => resolve(undefined as T);
        tx.onerror = () =>
          reject(tx.error ?? new Error(`IndexedDB ${label} failed.`));
        tx.onabort = () =>
          reject(tx.error ?? new Error(`IndexedDB ${label} aborted.`));
      }
    });
  };

  return {
    put: (cp) =>
      runTx('readwrite', 'put', (s) => {
        s.put(cp);
        return undefined;
      }),
    get: (id) =>
      runTx(
        'readonly',
        'get',
        (s) => s.get(id),
        (v) => (isSessionCheckpoint(v) ? v : null),
      ),
    delete: (id) =>
      runTx('readwrite', 'delete', (s) => {
        s.delete(id);
        return undefined;
      }),
    getAll: () =>
      runTx(
        'readonly',
        'getAll',
        (s) => s.getAll(),
        (v) => (Array.isArray(v) ? v.filter(isSessionCheckpoint) : []),
      ),
  };
}

export class AgentSessionStore {
  private readonly sessionStorage: StorageAreaLike;
  private readonly indexedDb: SessionIndexedDbAdapter | null;
  private readonly writeQueues = new Map<string, Promise<void>>();
  private readonly memoryOnlySessions = new Map<string, SessionCheckpoint>();
  private accessLevelApplied = false;

  constructor(deps: AgentSessionStoreDependencies = {}) {
    this.sessionStorage = browser.storage.session;
    if (deps.indexedDb !== undefined) {
      this.indexedDb = deps.indexedDb;
    } else {
      const idb = globalThis.indexedDB;
      this.indexedDb =
        idb && typeof idb.open === 'function'
          ? createBrowserIndexedDbAdapter(idb)
          : null;
    }
  }

  private enqueue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    let tail!: Promise<void>;
    const cleanup = () => {
      if (this.writeQueues.get(sessionId) === tail) {
        this.writeQueues.delete(sessionId);
      }
    };
    tail = next.then(cleanup, cleanup);
    this.writeQueues.set(sessionId, tail);
    return next;
  }

  private async ensureAccessLevel(): Promise<void> {
    if (this.accessLevelApplied) return;
    if (await applyTrustedContextsAccessLevel(this.sessionStorage)) {
      this.accessLevelApplied = true;
    }
  }

  private async purgePersisted(sessionId: string): Promise<void> {
    await this.sessionStorage.remove(getStorageKey(sessionId)).catch(() => {});
    if (this.indexedDb) {
      await this.indexedDb.delete(sessionId).catch(() => {});
    }
  }

  private async resolveLoadedCheckpoint(
    sessionId: string,
    candidate: unknown,
  ): Promise<SessionCheckpoint | null> {
    if (!isSessionCheckpoint(candidate)) return null;
    if (candidate.hasIncognitoTab) {
      await this.purgePersisted(sessionId);
      return null;
    }
    return structuredClone(candidate);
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

      await this.ensureAccessLevel();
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

  async loadCheckpoint(sessionId: string): Promise<SessionCheckpoint | null> {
    assertValidSessionId(sessionId);

    return this.enqueue(sessionId, async () => {
      const inMemory = this.memoryOnlySessions.get(sessionId);
      if (inMemory) return structuredClone(inMemory);

      const key = getStorageKey(sessionId);
      const sessionRes = await this.sessionStorage.get(key);
      const fromSession = await this.resolveLoadedCheckpoint(
        sessionId,
        sessionRes[key],
      );
      if (fromSession) return fromSession;

      if (this.indexedDb) {
        return this.resolveLoadedCheckpoint(
          sessionId,
          await this.indexedDb.get(sessionId),
        );
      }
      return null;
    });
  }

  async listCheckpoints(): Promise<SessionCheckpoint[]> {
    while (this.writeQueues.size > 0) {
      await Promise.all(this.writeQueues.values());
    }

    const byId = new Map<string, SessionCheckpoint>();
    const allSession = await this.sessionStorage.get(null);
    for (const [key, val] of Object.entries(allSession)) {
      if (
        key.startsWith(SESSION_CHECKPOINT_PREFIX) &&
        isSessionCheckpoint(val) &&
        !val.hasIncognitoTab
      ) {
        byId.set(val.sessionId, structuredClone(val));
      }
    }

    if (this.indexedDb) {
      for (const cp of await this.indexedDb.getAll()) {
        if (cp.hasIncognitoTab) continue;
        const existing = byId.get(cp.sessionId);
        if (!existing || cp.updatedAt > existing.updatedAt) {
          byId.set(cp.sessionId, structuredClone(cp));
        }
      }
    }

    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async getLatestResumableCheckpoint(): Promise<SessionCheckpoint | null> {
    const checkpoints = await this.listCheckpoints();
    return (
      checkpoints.find(
        (cp) => !cp.hasIncognitoTab && RESUMABLE_STATUSES.has(cp.status),
      ) ?? null
    );
  }

  async deleteCheckpoint(sessionId: string): Promise<void> {
    assertValidSessionId(sessionId);
    return this.enqueue(sessionId, async () => {
      this.memoryOnlySessions.delete(sessionId);
      await this.purgePersisted(sessionId);
    });
  }
}
