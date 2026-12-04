import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError } from '../src/net/ApiClient.js';
import { signalFromWire, type Signal, type SignalWire } from '../src/net/signals.js';
import {
  answerQuestionsInOneReply,
  answersLabeledByQuestion,
  isMissingRouteRefusal,
  planQuestionAnswers,
  subscribeToSignalChanges,
} from '../src/store/signalResolve.js';

// A surface that shows every waiting question of a session at once collects an
// answer to each and sends them together. One group goes through the one door,
// as a card sends it. Several groups cannot go one after another: each answer
// is a message, and a message retires every question still open on the thread.
// These pin what goes on the wire for each mix of groups, against a server that
// has the session route and against one that does not, and that no answer is
// dropped on either.

const BASE = '/api/bridge';

interface Call {
  path: string;
  body: unknown;
}

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

/** What a server built before the session route answers for it: the router's
 *  own plain-text 404. */
const NO_SUCH_ROUTE = respond(404, '404 page not found\n');

function client(route: (path: string, body: unknown) => Response): { api: ApiClient; calls: Call[] } {
  const calls: Call[] = [];
  const fetchStub = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = String(url).slice(BASE.length);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ path, body });
    return route(path, body);
  };
  return { api: new ApiClient({ fetch: fetchStub as unknown as typeof fetch, basePath: BASE }), calls };
}

function question(overrides: Partial<SignalWire>): Signal {
  return signalFromWire({
    id: 'sig-1',
    session_id: 'br_a',
    kind: 'question',
    source: 'derived',
    surface: 'chat',
    title: 'Which database?',
    state: 'open',
    created_at: '2026-08-17T10:00:00Z',
    ...overrides,
  });
}

const database = question({ id: 'sig-db', title: 'Which database?' });
const checks = question({ id: 'sig-checks', title: 'Which checks?' });
const shipIt = question({ id: 'sig-ship', title: 'Ship it?', request_id: 'dqgroup_1' });
const branch = question({ id: 'sig-branch', title: 'Which branch?', request_id: 'dqgroup_1' });
const toolPort = question({ id: 'sig-port', title: 'Which port?', source: 'tool', request_id: 'hreq_1' });

const ok = (): Response => respond(200, { status: 'answered' });

describe('one group goes through the one door', () => {
  it('posts the questions one turn asked to /signals/{id}/answer, each with its own answer', async () => {
    const { api, calls } = client(ok);

    const delivery = await answerQuestionsInOneReply(api, [shipIt, branch], {
      'sig-ship': { pickedOptionValues: ['Yes'] },
      'sig-branch': { pickedOptionValues: ['main'], text: 'after the freeze' },
    });

    expect(calls).toEqual([
      { path: '/signals/sig-ship/answer', body: { answers: { 'sig-ship': 'Yes', 'sig-branch': 'main\n\nafter the freeze' } } },
    ]);
    expect(delivery.sentVia).toEqual(['question_group']);
  });
});

describe('several groups go in one reply', () => {
  it('posts every answer to the session route when the server has it', async () => {
    const { api, calls } = client(ok);

    const delivery = await answerQuestionsInOneReply(api, [database, checks], {
      'sig-db': { pickedOptionValues: ['Staging'] },
      'sig-checks': { text: 'unit tests first' },
    });

    expect(calls).toEqual([
      {
        path: '/sessions/br_a/signals/answer',
        body: { answers: { 'sig-db': 'Staging', 'sig-checks': 'unit tests first' } },
      },
    ]);
    expect(delivery.sentVia).toEqual(['session_questions']);
  });

  it('folds every answer into the first lone question on a server without the route', async () => {
    const { api, calls } = client((path) => (path.startsWith('/sessions/') ? NO_SUCH_ROUTE : ok()));

    const delivery = await answerQuestionsInOneReply(api, [database, checks], {
      'sig-db': { pickedOptionValues: ['Staging'] },
      'sig-checks': { text: 'unit tests first' },
    });

    // A lone question's answer is sent verbatim, so the labels are in it and
    // the session reads both answers in one message.
    expect(calls[1]).toEqual({
      path: '/signals/sig-db/answer',
      body: { answers: { 'sig-db': 'Which database?\nStaging\n\nWhich checks?\nunit tests first' } },
    });
    expect(calls).toHaveLength(2);
    expect(delivery.sentVia).toEqual(['first_group_reply']);
  });

  it('puts the later groups at the end of the first group’s last answer on a server without the route', async () => {
    const { api, calls } = client((path) => (path.startsWith('/sessions/') ? NO_SUCH_ROUTE : ok()));

    await answerQuestionsInOneReply(api, [shipIt, branch, database], {
      'sig-ship': { pickedOptionValues: ['Yes'] },
      'sig-branch': { pickedOptionValues: ['main'] },
      'sig-db': { pickedOptionValues: ['Staging'] },
    });

    // The server labels a group's answers itself, so its message is
    // "Ship it?\nYes\n\nWhich branch?\nmain\n\nWhich database?\nStaging".
    expect(calls[1]).toEqual({
      path: '/signals/sig-ship/answer',
      body: { answers: { 'sig-ship': 'Yes', 'sig-branch': 'main\n\nWhich database?\nStaging' } },
    });
  });

  it('does not read a handler’s own JSON 404 as a missing route', async () => {
    const sessionNotFound = respond(404, { error: { code: 'session_not_found', message: 'session br_a not found' } });
    const { api, calls } = client(() => sessionNotFound);

    await expect(
      answerQuestionsInOneReply(api, [database, checks], {
        'sig-db': { text: 'Staging' },
        'sig-checks': { text: 'unit' },
      }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(calls).toHaveLength(1);
  });
});

describe('a tool call’s questions keep their own request', () => {
  it('answers the tool call first, then the rest', async () => {
    const { api, calls } = client(ok);

    const delivery = await answerQuestionsInOneReply(api, [database, toolPort], {
      'sig-db': { text: 'Staging' },
      'sig-port': { pickedOptionValues: ['5219'] },
    });

    expect(calls).toEqual([
      { path: '/signals/sig-port/answer', body: { answers: { 'sig-port': '5219' } } },
      { path: '/signals/sig-db/answer', body: { answers: { 'sig-db': 'Staging' } } },
    ]);
    expect(delivery.sentVia).toEqual(['question_group', 'question_group']);
  });

  it('sends a later step’s answers as a message when its questions were closed first', async () => {
    // The tool call had died, so its answer went out as a message and retired
    // the question after it. That question's answer must still arrive.
    const alreadyResolved = respond(409, { error: { code: 'already_resolved', message: 'signal sig-db is already dismissed' } });
    const { api, calls } = client((path) => (path === '/signals/sig-db/answer' ? alreadyResolved : ok()));

    const delivery = await answerQuestionsInOneReply(api, [database, toolPort], {
      'sig-db': { text: 'Staging' },
      'sig-port': { pickedOptionValues: ['5219'] },
    });

    expect(calls[2]).toEqual({ path: '/sessions/br_a/send', body: { message: 'Which database?\nStaging' } });
    expect(delivery.sentVia).toEqual(['question_group', 'message']);
  });

  it('shows the refusal when the first step is refused, and sends nothing after it', async () => {
    const alreadyResolved = respond(409, { error: { code: 'already_resolved', message: 'signal sig-port is already answered' } });
    const { api, calls } = client(() => alreadyResolved);
    let announced = 0;
    const unsubscribe = subscribeToSignalChanges(() => announced++);

    await expect(
      answerQuestionsInOneReply(api, [database, toolPort], {
        'sig-db': { text: 'Staging' },
        'sig-port': { pickedOptionValues: ['5219'] },
      }),
    ).rejects.toBeInstanceOf(ApiError);
    unsubscribe();

    expect(calls).toHaveLength(1);
    expect(announced).toBe(0);
  });
});

describe('what is refused before any request', () => {
  it('refuses while a question has no answer', async () => {
    const { api, calls } = client(ok);
    await expect(
      answerQuestionsInOneReply(api, [database, checks], { 'sig-db': { text: 'Staging' } }),
    ).rejects.toThrow(/every question/);
    expect(calls).toHaveLength(0);
  });

  it('refuses questions of two sessions', async () => {
    const { api, calls } = client(ok);
    const elsewhere = question({ id: 'sig-x', session_id: 'br_b' });
    await expect(
      answerQuestionsInOneReply(api, [database, elsewhere], { 'sig-db': { text: 'a' }, 'sig-x': { text: 'b' } }),
    ).rejects.toThrow(/different sessions/);
    expect(calls).toHaveLength(0);
  });
});

describe('the pure pieces', () => {
  it('labels each answer with its question, as the server does for a group', () => {
    expect(answersLabeledByQuestion([shipIt, branch], { 'sig-ship': 'Yes', 'sig-branch': 'main' })).toBe(
      'Ship it?\nYes\n\nWhich branch?\nmain',
    );
  });

  it('plans one step for one group and none for no question', () => {
    expect(planQuestionAnswers([], {})).toEqual([]);
    expect(planQuestionAnswers([database], { 'sig-db': 'Staging' })).toEqual([
      { via: 'question_group', signalId: 'sig-db', answers: { 'sig-db': 'Staging' }, labeledAnswers: 'Which database?\nStaging' },
    ]);
  });

  it('reads only a non-JSON 404 or 405 as a missing route', () => {
    const refusal = (status: number, body: string): ApiError =>
      new ApiError({ message: 'refused', status, body, method: 'POST', path: '/x' });
    expect(isMissingRouteRefusal(refusal(404, '404 page not found\n'))).toBe(true);
    expect(isMissingRouteRefusal(refusal(405, 'Method Not Allowed\n'))).toBe(true);
    expect(isMissingRouteRefusal(refusal(404, '{"error":{"code":"signal_not_found"}}'))).toBe(false);
    expect(isMissingRouteRefusal(refusal(409, 'conflict'))).toBe(false);
    expect(isMissingRouteRefusal(new Error('network'))).toBe(false);
  });
});
