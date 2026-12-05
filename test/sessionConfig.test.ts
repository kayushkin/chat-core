import { describe, expect, it } from 'vitest';
import { ApiClient } from '../src/net/ApiClient.js';
import { createChatStore } from '../src/store/ChatStore.js';
import { changeSessionConfig } from '../src/store/sessionConfig.js';
import type { ManagedSessionDetail } from '../src/net/types.js';

/** One canned answer per `METHOD path`. A request with no answer fails the test loudly. */
type Answer = { status: number; body?: unknown };

function fakeApi(answers: Record<string, Answer>, seen: string[] = []): ApiClient {
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.replace('/api/bridge', '')}`;
    seen.push(key);
    const answer = answers[key];
    if (!answer) throw new Error(`no canned answer for ${key}`);
    const text = answer.body === undefined ? '' : JSON.stringify(answer.body);
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      statusText: '',
      json: async () => (answer.body === undefined ? Promise.reject(new Error('no body')) : answer.body),
      text: async () => text,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return new ApiClient({ fetch: fetchFn, basePath: '/api/bridge' });
}

function detail(sessionId: string, model: string): ManagedSessionDetail {
  return {
    sessionId,
    summary: {
      sessionId,
      state: 'idle',
      harness: 'claude_code',
      instanceId: 'inst1',
      type: 'interactive',
      purpose: 'chat',
      mode: 'events',
      folderName: '',
      displayName: sessionId,
      agentId: '',
      updatedAt: '2026-12-04T10:00:00-08:00',
      createdAt: '2026-12-04T10:00:00-08:00',
    },
    info: { model, permissionMode: 'bypass' } as ManagedSessionDetail['info'],
    harnessConfig: { model, effort: 'high', permissionMode: 'bypass' },
  };
}

/** The session record the bridge answers with, as `GET /sessions/{id}` and
 *  `POST /sessions/{id}/config` both send it. */
function sessionRecord(sessionId: string, model: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    harness: 'claude_code',
    instance_id: 'inst1',
    state: 'idle',
    harness_config: { model, effort: 'high', permission_mode: 'bypass' },
  };
}

function savedModelOf(store: ReturnType<typeof createChatStore>, sessionId: string): string | undefined {
  return store.getState().sessionDetail.get(sessionId)?.harnessConfig?.model;
}

describe('changeSessionConfig — the cached harnessConfig follows what the server saved', () => {
  it('puts the saved model in the cache of the session it was changed on, and only that one', async () => {
    // The 2026-12-04 case: two chats both saved as Fable, Opus picked in the first.
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    store.getState().actions.setSessionDetail('br_b', detail('br_b', 'claude-fable-5-2'));
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 200, body: sessionRecord('br_a', 'claude-opus-5-5') },
    });

    await changeSessionConfig({ store, api }, 'br_a', { model: 'claude-opus-5-5' });

    expect(savedModelOf(store, 'br_a')).toBe('claude-opus-5-5');
    expect(savedModelOf(store, 'br_b')).toBe('claude-fable-5-2');
  });

  it('takes the model id the server resolved, not the name that was sent', async () => {
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 200, body: sessionRecord('br_a', 'claude-opus-5-5') },
    });

    await changeSessionConfig({ store, api }, 'br_a', { model: 'balanced' });

    expect(savedModelOf(store, 'br_a')).toBe('claude-opus-5-5');
  });

  it('keeps the rest of the cached detail, including the running model the harness reported', async () => {
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 200, body: sessionRecord('br_a', 'claude-opus-5-5') },
    });

    await changeSessionConfig({ store, api }, 'br_a', { model: 'claude-opus-5-5' });

    const cached = store.getState().sessionDetail.get('br_a');
    expect(cached?.info?.model).toBe('claude-fable-5-2');
    expect(cached?.harnessConfig).toEqual({ model: 'claude-opus-5-5', effort: 'high', permissionMode: 'bypass' });
  });

  it('throws when an accepted change comes back with no harness_config, and leaves the cache alone', async () => {
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 200, body: { session_id: 'br_a' } },
    });

    await expect(changeSessionConfig({ store, api }, 'br_a', { model: 'claude-opus-5-5' })).rejects.toThrow(
      /carried no harness_config/,
    );
    expect(savedModelOf(store, 'br_a')).toBe('claude-fable-5-2');
  });

  it('on a 409, rethrows and caches the change the server saved before it refused', async () => {
    // 409: saved, but the running process could not take it. The next start uses it.
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    const seen: string[] = [];
    const api = fakeApi(
      {
        'POST /sessions/br_a/config': { status: 409, body: 'session busy' },
        'GET /sessions/br_a': { status: 200, body: sessionRecord('br_a', 'claude-opus-5-5') },
      },
      seen,
    );

    await expect(changeSessionConfig({ store, api }, 'br_a', { model: 'claude-opus-5-5' })).rejects.toThrow(/409/);
    expect(seen).toEqual(['POST /sessions/br_a/config', 'GET /sessions/br_a']);
    expect(savedModelOf(store, 'br_a')).toBe('claude-opus-5-5');
  });

  it('on a 400, rethrows and keeps the model the server still has', async () => {
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 400, body: { error: { code: 'model_unresolvable' } } },
      'GET /sessions/br_a': { status: 200, body: sessionRecord('br_a', 'claude-fable-5-2') },
    });

    await expect(changeSessionConfig({ store, api }, 'br_a', { model: 'no-such-model' })).rejects.toThrow(/400/);
    expect(savedModelOf(store, 'br_a')).toBe('claude-fable-5-2');
  });

  it('names both failures when the read-back after a refusal fails too', async () => {
    const store = createChatStore();
    store.getState().actions.setSessionDetail('br_a', detail('br_a', 'claude-fable-5-2'));
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 409, body: 'session busy' },
      'GET /sessions/br_a': { status: 502, body: 'bad gateway' },
    });

    const failure = await changeSessionConfig({ store, api }, 'br_a', { model: 'claude-opus-5-5' }).catch(
      (e: unknown) => e,
    );
    expect(String(failure)).toMatch(/409.*reading the session's saved settings back also failed.*502/);
    expect(savedModelOf(store, 'br_a')).toBe('claude-fable-5-2');
  });

  it('leaves a session whose detail is not cached alone, with no error', async () => {
    const store = createChatStore();
    const api = fakeApi({
      'POST /sessions/br_a/config': { status: 200, body: sessionRecord('br_a', 'claude-opus-5-5') },
    });

    await changeSessionConfig({ store, api }, 'br_a', { model: 'claude-opus-5-5' });

    expect(store.getState().sessionDetail.has('br_a')).toBe(false);
  });
});
