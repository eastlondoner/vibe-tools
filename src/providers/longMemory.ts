/**
 * Optional LongMemory integration (https://github.com/CaviraOSS/LongMemory).
 *
 * Opt-in only: `longmemory` is declared in optionalDependencies and is imported
 * lazily on the first operation, so nothing loads unless this adapter is used.
 *
 * Verified against the published longmemory@2.1.6 tarball (ESM, Node.js >= 20).
 * Only the surface verified there is used: createMemory(), memory.ingest(),
 * memory.recall(), memory.close() and the `store`, `db_path`, `user_id`,
 * `tenant_id` options of createMemory.
 */

const DEFAULT_TIMEOUT_MS = 30_000;

/** Raised when the optional `longmemory` package is missing or unexpected. */
export class LongMemoryUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LongMemoryUnavailableError';
  }
}

export interface LongMemoryConfig {
  /** Namespace sent with every ingest/recall call. Required for isolation. */
  userId: string;
  /** Persist memories in SQLite at `dbPath` instead of the in-memory store. */
  store?: 'sqlite';
  /** Required when `store` is `sqlite`. */
  dbPath?: string;
  /** Tenant recorded with the SQLite database; requires `store: 'sqlite'`. */
  tenantId?: string;
  /** Timeout applied to each LongMemory operation. Defaults to 30 seconds. */
  timeoutMs?: number;
}

export interface LongMemoryRecallOptions {
  mode?: 'strict';
}

export interface LongMemoryClient {
  /** Store `text` in the memory of the configured user. */
  ingest(text: string): Promise<void>;
  /** Retrieve evidence for `text`. The result shape is passed through unchanged. */
  recall(text: string, options?: LongMemoryRecallOptions): Promise<unknown>;
  /** Release the underlying store. Safe to call more than once. */
  close(): Promise<void>;
}

// Verified createMemory options for the persistent (SQLite) store.
interface LongMemoryCreateOptions {
  store: 'sqlite';
  db_path: string;
  user_id: string;
  tenant_id?: string;
}

// Verified runtime shape of the handles returned by createMemory().
interface LongMemoryMemory {
  ingest(input: { user_id: string; text: string }): Promise<unknown>;
  recall(input: { text: string; mode?: 'strict' }): Promise<unknown>;
  close(): Promise<void>;
}

interface LongMemoryModule {
  createMemory(options?: LongMemoryCreateOptions): Promise<LongMemoryMemory>;
}

function unavailableMessage(detail: string, cause?: unknown): string {
  const causeMessage = cause instanceof Error && cause.message ? ` (${cause.message})` : '';
  return (
    `The optional "longmemory" package ${detail}${causeMessage}. ` +
    'It requires Node.js >= 20; install it with "npm install longmemory" ' +
    '(or your package manager equivalent) before using LongMemory.'
  );
}

async function importLongMemory(): Promise<LongMemoryModule> {
  let loaded: unknown;
  let createMemory: unknown;
  try {
    // Lazily resolved so the optional package loads only when this adapter is used.
    loaded = await import('longmemory');
    // Native ESM yields undefined for a missing export, but Vitest's module mock
    // throws on read, so the export check has to live under the same guard.
    createMemory = (loaded as Partial<LongMemoryModule> | null | undefined)?.createMemory;
  } catch (error) {
    throw new LongMemoryUnavailableError(unavailableMessage('could not be loaded', error), {
      cause: error,
    });
  }

  if (typeof createMemory !== 'function') {
    throw new LongMemoryUnavailableError(unavailableMessage('does not export createMemory()'));
  }

  return loaded as LongMemoryModule;
}

// LongMemory has no cancellation hook, so a timeout only stops waiting on the
// call; the underlying request may still complete in the background.
async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`LongMemory ${label} timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function resolveTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('LongMemory timeoutMs must be a positive number of milliseconds');
  }
  return timeoutMs;
}

function buildCreateOptions(config: LongMemoryConfig): LongMemoryCreateOptions | undefined {
  if (config.store !== 'sqlite') {
    if (config.dbPath !== undefined || config.tenantId !== undefined) {
      throw new Error('LongMemory dbPath and tenantId require store: "sqlite"');
    }
    return undefined;
  }

  if (!config.dbPath) {
    throw new Error('LongMemory store: "sqlite" requires dbPath');
  }

  const options: LongMemoryCreateOptions = {
    store: 'sqlite',
    db_path: config.dbPath,
    user_id: config.userId,
  };
  if (config.tenantId !== undefined) options.tenant_id = config.tenantId;
  return options;
}

/**
 * Create an opt-in LongMemory client. Nothing is imported until the first
 * ingest/recall call, so the default vibe-tools path stays unchanged.
 */
export async function createLongMemoryClient(config: LongMemoryConfig): Promise<LongMemoryClient> {
  if (typeof config.userId !== 'string' || config.userId.trim() === '') {
    throw new Error('LongMemory requires a non-empty userId to isolate memories');
  }

  const userId = config.userId;
  const timeoutMs = resolveTimeout(config.timeoutMs);
  const createOptions = buildCreateOptions(config);

  let memoryPromise: Promise<LongMemoryMemory> | undefined;
  let closed = false;

  const getMemory = (): Promise<LongMemoryMemory> => {
    memoryPromise ??= (async () => {
      const { createMemory } = await importLongMemory();
      const create = createOptions ? createMemory(createOptions) : createMemory();
      return withTimeout(Promise.resolve(create), timeoutMs, 'open');
    })();
    return memoryPromise;
  };

  const requireOpen = (): void => {
    if (closed) throw new Error('LongMemory client is closed');
  };

  return {
    async ingest(text: string): Promise<void> {
      requireOpen();
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('LongMemory ingest requires non-empty text');
      }
      const memory = await getMemory();
      await withTimeout(memory.ingest({ user_id: userId, text }), timeoutMs, 'ingest');
    },

    async recall(text: string, options?: LongMemoryRecallOptions): Promise<unknown> {
      requireOpen();
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('LongMemory recall requires non-empty text');
      }
      const memory = await getMemory();
      const input: { text: string; mode?: 'strict' } = { text };
      if (options?.mode !== undefined) input.mode = options.mode;
      return withTimeout(memory.recall(input), timeoutMs, 'recall');
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (!memoryPromise) return;
      const memory = await memoryPromise;
      await withTimeout(memory.close(), timeoutMs, 'close');
    },
  };
}
