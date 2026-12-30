import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real `longmemory` package is optional, so these tests replace it with a
// recording double and assert the exact call contract the adapter relies on.
const state = vi.hoisted(() => ({
  createCalls: [] as unknown[],
  ingestCalls: [] as unknown[],
  recallCalls: [] as unknown[],
  closeCalls: 0,
  ingestDelayMs: 0,
  createError: null as Error | null,
}));

vi.mock('longmemory', () => ({
  createMemory: async (options?: unknown) => {
    state.createCalls.push(options);
    if (state.createError) throw state.createError;
    return {
      ingest: async (input: unknown) => {
        state.ingestCalls.push(input);
        if (state.ingestDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.ingestDelayMs));
        }
        return { stored: true };
      },
      recall: async (input: unknown) => {
        state.recallCalls.push(input);
        return { evidence: ['I prefer TypeScript'] };
      },
      close: async () => {
        state.closeCalls += 1;
      },
    };
  },
}));

import { createLongMemoryClient } from '../../src/providers/longMemory';

beforeEach(() => {
  state.createCalls.length = 0;
  state.ingestCalls.length = 0;
  state.recallCalls.length = 0;
  state.closeCalls = 0;
  state.ingestDelayMs = 0;
  state.createError = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createLongMemoryClient validation', () => {
  it('requires a non-empty userId and never opens the store', async () => {
    await expect(createLongMemoryClient({ userId: '' })).rejects.toThrow(/non-empty userId/);
    await expect(createLongMemoryClient({ userId: '   ' })).rejects.toThrow(/non-empty userId/);
    expect(state.createCalls).toHaveLength(0);
  });

  it('rejects sqlite persistence without a dbPath', async () => {
    await expect(createLongMemoryClient({ userId: 'alice', store: 'sqlite' })).rejects.toThrow(
      /requires dbPath/
    );
  });

  it('rejects dbPath or tenantId without the sqlite store', async () => {
    await expect(
      createLongMemoryClient({ userId: 'alice', dbPath: './memory.db' })
    ).rejects.toThrow(/require store/);
    await expect(createLongMemoryClient({ userId: 'alice', tenantId: 'acme' })).rejects.toThrow(
      /require store/
    );
  });

  it('rejects non-positive or non-finite timeouts', async () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(createLongMemoryClient({ userId: 'alice', timeoutMs })).rejects.toThrow(
        /timeoutMs must be a positive number/
      );
    }
  });
});

describe('LongMemory client contract', () => {
  it('opens the store lazily and only once', async () => {
    const client = await createLongMemoryClient({ userId: 'alice' });
    expect(state.createCalls).toHaveLength(0);

    await client.ingest('I prefer TypeScript.');
    await client.recall('Which language?');

    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0]).toBeUndefined();
  });

  it('sends the configured user and exact text on ingest', async () => {
    const client = await createLongMemoryClient({ userId: 'alice' });

    await client.ingest('I prefer TypeScript.');
    await client.ingest('I work in London.');

    expect(state.ingestCalls).toEqual([
      { user_id: 'alice', text: 'I prefer TypeScript.' },
      { user_id: 'alice', text: 'I work in London.' },
    ]);
  });

  it('passes recall options through and returns the result unchanged', async () => {
    const client = await createLongMemoryClient({ userId: 'alice' });

    const result = await client.recall('Which language?', { mode: 'strict' });

    expect(state.recallCalls).toEqual([{ text: 'Which language?', mode: 'strict' }]);
    expect(result).toEqual({ evidence: ['I prefer TypeScript'] });
  });

  it('omits the recall mode when it is not requested', async () => {
    const client = await createLongMemoryClient({ userId: 'alice' });

    await client.recall('Which language?');

    expect(state.recallCalls).toEqual([{ text: 'Which language?' }]);
  });

  it('maps sqlite persistence options to createMemory', async () => {
    const client = await createLongMemoryClient({
      userId: 'alice',
      store: 'sqlite',
      dbPath: './longmemory.db',
      tenantId: 'acme',
    });

    await client.ingest('tenant scoped');

    expect(state.createCalls).toEqual([
      { store: 'sqlite', db_path: './longmemory.db', user_id: 'alice', tenant_id: 'acme' },
    ]);
    expect(state.ingestCalls).toEqual([{ user_id: 'alice', text: 'tenant scoped' }]);
  });

  it('rejects blank ingest and recall text without touching the store', async () => {
    const client = await createLongMemoryClient({ userId: 'bob' });

    await expect(client.ingest('  ')).rejects.toThrow(/ingest requires non-empty text/);
    await expect(client.recall('')).rejects.toThrow(/recall requires non-empty text/);
    expect(state.createCalls).toHaveLength(0);
  });

  it('times out long operations', async () => {
    state.ingestDelayMs = 50;
    const client = await createLongMemoryClient({ userId: 'alice', timeoutMs: 10 });

    await expect(client.ingest('slow')).rejects.toThrow(/timed out after 10ms/);
  });

  it('propagates store failures', async () => {
    state.createError = new Error('database unavailable');
    const client = await createLongMemoryClient({ userId: 'alice' });

    await expect(client.ingest('hello')).rejects.toThrow(/database unavailable/);
  });

  it('closes once and refuses further work', async () => {
    const client = await createLongMemoryClient({ userId: 'alice' });
    await client.ingest('remember me');

    await client.close();
    await client.close();

    expect(state.closeCalls).toBe(1);
    await expect(client.ingest('too late')).rejects.toThrow(/client is closed/);
    await expect(client.recall('too late')).rejects.toThrow(/client is closed/);
  });

  it('leaves the store untouched when closed before first use', async () => {
    const client = await createLongMemoryClient({ userId: 'alice' });

    await client.close();

    expect(state.createCalls).toHaveLength(0);
    expect(state.closeCalls).toBe(0);
  });
});

describe('module shape guard', () => {
  it('reports install guidance when the export is missing', async () => {
    vi.resetModules();
    vi.doMock('longmemory', () => ({}));

    try {
      const adapter = await import('../../src/providers/longMemory');
      const client = await adapter.createLongMemoryClient({ userId: 'alice' });

      const error = await client.ingest('hello').catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(adapter.LongMemoryUnavailableError);
      expect((error as Error).message).toMatch(/npm install longmemory/);
      expect((error as Error).message).toMatch(/Node\.js >= 20/);
    } finally {
      vi.doUnmock('longmemory');
      vi.resetModules();
    }
  });
});
