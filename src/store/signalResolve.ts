import { ApiError, type ApiClient } from '../net/ApiClient.js';
import {
  groupSignalsByRequest,
  SIGNAL_KIND_NOTIFICATION,
  SIGNAL_SOURCE_TOOL,
  SIGNAL_STATE_ACKNOWLEDGED,
  SIGNAL_STATE_DISMISSED,
  type Signal,
  type SignalAnswerDraft,
  type SignalRequest,
} from '../net/signals.js';

// The verbs that close a signal. Ported from bridge-ui's `signalData.ts`, which
// is the working v1 of this feature.
//
// They live in `store/` rather than on `ApiClient` because answering a signal is
// ORCHESTRATION, not one request: the tool path reads the parked hook back
// before it writes (see `resolveSignalQuestions`), and the derived path resolves
// through an entirely different endpoint. `ApiClient` stays a thin, honest
// pass-through over each individual route; the decision about which route
// answers which signal is here, once, for every surface that renders a card.

/** Every mounted signal surface reads the same records, so a resolve on one has
 *  to reach the others: answering in a sidebar inbox while a RefChip panel is
 *  open on the same session otherwise leaves the panel offering a question that
 *  is already answered. The server's `signal` frame covers changes made outside
 *  this tab; this announcement covers the one the tab just made itself, without
 *  waiting for the round trip back.
 *
 *  This is a refetch trigger, NOT a cache — each surface still asks the server
 *  what is open, so the server stays the single source of truth for state. */
const signalChangeListeners = new Set<() => void>();

/** Be told that a signal was resolved somewhere in this tab. Returns the
 *  unsubscribe function. */
export function subscribeToSignalChanges(listener: () => void): () => void {
  signalChangeListeners.add(listener);
  return () => {
    signalChangeListeners.delete(listener);
  };
}

export function announceSignalsChanged(): void {
  for (const listener of signalChangeListeners) listener();
}

/** What goes on the wire for one signal: the picked options, then the typed
 *  text. Empty means unanswered.
 *
 *  A human can pick options AND write something — "these three, but staging
 *  first" — so both go out, the picks on the first line and the text after a
 *  blank line. Either alone is a whole answer too.
 *
 *  Several picked options join with ', '. That is not a display choice: the
 *  answer wire is one string per question, and a comma-joined list is what
 *  AskUserQuestion's own input schema accepts for a multiSelect answer. */
export function answerTextOf(answer: SignalAnswerDraft | undefined): string {
  const picked = (answer?.pickedOptionValues ?? []).filter((v) => v !== '').join(', ');
  const typed = (answer?.text ?? '').trim();
  return [picked, typed].filter((part) => part !== '').join('\n\n');
}

/** The signals in a request that need an ANSWER. Notifications ride in the same
 *  group but are acknowledged one at a time, so they never gate a submit. */
export function questionsIn(request: SignalRequest): Signal[] {
  return request.signals.filter((s) => s.kind !== SIGNAL_KIND_NOTIFICATION);
}

/** Whether the whole request is ready to submit.
 *
 *  One AskUserQuestion call carries several questions and resolves ONCE, so
 *  answering a single question in isolation would resolve the whole request with
 *  the rest unanswered. A surface must keep its submit disabled until this is
 *  true. */
export function everyQuestionAnswered(
  request: SignalRequest,
  answersBySignalId: Readonly<Record<string, SignalAnswerDraft>>,
): boolean {
  const questions = questionsIn(request);
  return (
    questions.length > 0 && questions.every((s) => answerTextOf(answersBySignalId[s.id]) !== '')
  );
}

/**
 * Submit one whole request group, whichever producer minted it.
 *
 * One POST, whatever raised the question and whether or not its session is
 * still running: the SERVER decides how the answer is delivered.
 *
 * This function used to make that decision. It read `requestId`, then either
 * re-fetched the parked tool input and posted a merged payload to the hook
 * route, or posted text to /send. Both were transport choices made on evidence
 * the client did not have — a `requestId` says a park EXISTED, not that it is
 * still live, and only bridge-server can tell. So the client could send an
 * answer into a park that had already died, and every other surface wanting to
 * answer a question had to reimplement the whole decision.
 *
 * `answersBySignalId` is keyed by signal id, which is what a form holds, and
 * that is now what goes on the wire. The title-keyed pairing the parked hook
 * needs is derived server-side, where the parked input already lives.
 */
export async function answerSignalRequest(
  api: ApiClient,
  request: SignalRequest,
  answersBySignalId: Readonly<Record<string, SignalAnswerDraft>>,
): Promise<void> {
  const questions = questionsIn(request);
  if (questions.length === 0) throw new Error('this request has no question to answer');
  if (!everyQuestionAnswered(request, answersBySignalId)) {
    // Kept as a local guard so a form can refuse before a round trip. The
    // server enforces it too, and the server's copy is the one that counts —
    // this one only saves a request.
    throw new Error('every question in this request has to be answered before it can be submitted');
  }
  const answers: Record<string, string> = {};
  for (const signal of questions) {
    answers[signal.id] = answerTextOf(answersBySignalId[signal.id]);
  }
  // Any question in the group addresses the whole group — the server resolves
  // the request the signal belongs to, not the one row. The first is simply
  // the one that is always there, having just been length-checked above.
  const [first] = questions as [Signal, ...Signal[]];
  await api.answerSignal(first.id, answers);
  announceSignalsChanged();
}

/** The one message that carries several answers: each answer under the
 *  question it answers, blocks separated by a blank line. The same text the
 *  server writes for a group (`AnswerTextForMessage` in llm-bridge-server), so
 *  a reply this client has to compose itself reads like one the server
 *  composed. */
export function answersLabeledByQuestion(
  questions: readonly Signal[],
  answerTextBySignalId: Readonly<Record<string, string>>,
): string {
  return questions.map((q) => `${q.title}\n${answerTextBySignalId[q.id] ?? ''}`).join('\n\n');
}

/** One request that carries answers, as `planQuestionAnswers` orders them. */
export type QuestionAnswerStep =
  | {
      /** POST /signals/{signalId}/answer: one group, through the one door. */
      via: 'question_group';
      signalId: string;
      answers: Record<string, string>;
      /** The step's answers under their questions, for the message that
       *  carries them when the step's questions were closed before it ran. */
      labeledAnswers: string;
    }
  | {
      /** POST /sessions/{sessionId}/signals/answer: several groups, one reply. */
      via: 'session_questions';
      sessionId: string;
      answers: Record<string, string>;
      labeledAnswers: string;
      /** The same answers for a server with no such route: every one of them
       *  folded into the first group's reply, so the session still gets one
       *  message that holds them all. */
      onAServerWithoutTheRoute: { signalId: string; answers: Record<string, string> };
    };

/** Which requests carry the answers to one session's questions, in order.
 *
 *  - One group — a tool call's questions, the questions one turn asked, or a
 *    lone question — is one POST to the one door, as a card sends it.
 *  - A tool call's group always goes through that door by itself, because
 *    only the server knows whether the call is still blocked on it, and a
 *    blocked call needs the answer handed to it. Those go first: handing a
 *    blocked call its answer sends no message, so it retires nothing.
 *  - Every other group goes in ONE reply. Answering them one after another
 *    cannot work: each answer is a message, and a message retires every
 *    question still open on the thread, so the second answer would find its
 *    question closed.
 *
 *  Pure: it reads the questions and the answer texts and builds requests. */
export function planQuestionAnswers(
  questions: readonly Signal[],
  answerTextBySignalId: Readonly<Record<string, string>>,
): QuestionAnswerStep[] {
  const answersOf = (group: readonly Signal[]): Record<string, string> =>
    Object.fromEntries(group.map((q) => [q.id, answerTextBySignalId[q.id] ?? '']));
  const groupStep = (group: readonly Signal[]): QuestionAnswerStep => ({
    via: 'question_group',
    signalId: (group[0] as Signal).id,
    answers: answersOf(group),
    labeledAnswers: answersLabeledByQuestion(group, answerTextBySignalId),
  });

  const groups = groupSignalsByRequest(questions).map((request) => request.signals);
  if (groups.length <= 1) return groups.map(groupStep);

  const askedByAToolCall = groups.filter((group) => (group[0] as Signal).source === SIGNAL_SOURCE_TOOL);
  const rest = groups.filter((group) => (group[0] as Signal).source !== SIGNAL_SOURCE_TOOL);
  const steps = askedByAToolCall.map(groupStep);
  if (rest.length === 1) steps.push(groupStep(rest[0] as Signal[]));
  if (rest.length > 1) {
    const inOneReply = rest.flat();
    const [firstGroup, ...laterGroups] = rest as [Signal[], ...Signal[][]];
    const labeledLater = answersLabeledByQuestion(laterGroups.flat(), answerTextBySignalId);
    // A lone question's answer is sent verbatim, so the labels have to be in
    // it; a group's answers are labeled by the server, so the later groups
    // ride at the end of its last answer. Either way the session reads the
    // same message the route would have sent.
    const foldedIntoTheFirstGroup: Record<string, string> =
      firstGroup.length === 1
        ? { [(firstGroup[0] as Signal).id]: answersLabeledByQuestion(inOneReply, answerTextBySignalId) }
        : {
            ...answersOf(firstGroup),
            [(firstGroup[firstGroup.length - 1] as Signal).id]:
              `${answerTextBySignalId[(firstGroup[firstGroup.length - 1] as Signal).id] ?? ''}\n\n${labeledLater}`,
          };
    steps.push({
      via: 'session_questions',
      sessionId: (inOneReply[0] as Signal).sessionId,
      answers: answersOf(inOneReply),
      labeledAnswers: answersLabeledByQuestion(inOneReply, answerTextBySignalId),
      onAServerWithoutTheRoute: { signalId: (firstGroup[0] as Signal).id, answers: foldedIntoTheFirstGroup },
    });
  }
  return steps;
}

/** Whether a refusal says the server has no such route at all.
 *
 *  llm-bridge-server's router answers an unknown path with a plain-text 404
 *  (or 405), while a handler's own refusal — an unknown session, a closed
 *  question — is a JSON error. So "404 and not JSON" is a server built before
 *  the route, and it is the only thing this reads as one. */
export function isMissingRouteRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 405)) return false;
  try {
    const parsed: unknown = JSON.parse(error.body);
    return typeof parsed !== 'object' || parsed === null;
  } catch {
    return true;
  }
}

/** How `answerQuestionsInOneReply` delivered the answers. */
export interface QuestionAnswersDelivery {
  /** One entry per request that carried answers, in the order sent:
   *  `question_group` and `session_questions` as planned,
   *  `first_group_reply` when the server had no session route and the answers
   *  went in the first group's reply, and `message` when a step's questions
   *  had been closed and its answers went as an ordinary message. */
  sentVia: Array<'question_group' | 'session_questions' | 'first_group_reply' | 'message'>;
}

/**
 * Answer every waiting question of ONE session in as few replies as the
 * server allows, losing none of the answers.
 *
 * A surface that shows several groups at once — the chat's answer tray —
 * collects an answer to each and sends them together. `answerSignalRequest`
 * cannot do that: it answers one group, and that reply retires the rest.
 *
 * What it guards against, in order:
 *
 *  - **A server with no session route.** The answers to the groups that share
 *    a reply are folded into the first group's answer (see
 *    `planQuestionAnswers`), so the session still gets every one of them in
 *    one message. Only the records differ: that server marks the first group
 *    answered and the others dismissed.
 *  - **A question closed before its step ran** (409). A dead tool call's
 *    answer is itself a message and retires the questions after it, and
 *    another tab may have answered first. Once any step has delivered, a
 *    later step that is refused this way sends its answers, labeled, as an
 *    ordinary message rather than dropping them. The first step is not
 *    rescued like that: nothing was sent, so the refusal is shown and the
 *    person decides.
 */
export async function answerQuestionsInOneReply(
  api: ApiClient,
  questions: readonly Signal[],
  answersBySignalId: Readonly<Record<string, SignalAnswerDraft>>,
): Promise<QuestionAnswersDelivery> {
  if (questions.length === 0) throw new Error('there is no question to answer');
  const sessionId = (questions[0] as Signal).sessionId;
  if (questions.some((q) => q.sessionId !== sessionId)) {
    throw new Error('questions of different sessions cannot be answered in one reply');
  }
  const answerTextBySignalId: Record<string, string> = {};
  for (const q of questions) {
    const text = answerTextOf(answersBySignalId[q.id]);
    if (text === '') throw new Error('every question has to be answered before the reply can be sent');
    answerTextBySignalId[q.id] = text;
  }

  const delivery: QuestionAnswersDelivery = { sentVia: [] };
  const closedBeforeTheirStep: string[] = [];
  try {
    for (const step of planQuestionAnswers(questions, answerTextBySignalId)) {
      try {
        if (step.via === 'question_group') {
          await api.answerSignal(step.signalId, step.answers);
          delivery.sentVia.push('question_group');
          continue;
        }
        try {
          await api.answerSessionQuestions(step.sessionId, step.answers);
          delivery.sentVia.push('session_questions');
        } catch (error) {
          if (!isMissingRouteRefusal(error)) throw error;
          await api.answerSignal(step.onAServerWithoutTheRoute.signalId, step.onAServerWithoutTheRoute.answers);
          delivery.sentVia.push('first_group_reply');
        }
      } catch (error) {
        const closed = error instanceof ApiError && error.status === 409;
        if (!closed || delivery.sentVia.length === 0) throw error;
        closedBeforeTheirStep.push(step.labeledAnswers);
      }
    }
    if (closedBeforeTheirStep.length > 0) {
      await api.send(sessionId, closedBeforeTheirStep.join('\n\n'));
      delivery.sentVia.push('message');
    }
  } finally {
    // Also after a failure part-way: the steps that did deliver closed their
    // questions, and every surface has to stop offering those.
    if (delivery.sentVia.length > 0) announceSignalsChanged();
  }
  return delivery;
}

/**
 * Acknowledge a notification: close it without answering anything.
 *
 * Notifications are the one signal kind with no answer to deliver, so they have
 * no producer-specific resolve path — a tool notification and a derived one both
 * close here, through the signal-level verb (POST /signals/{id}/resolve).
 *
 * The server refuses this for a QUESTION on purpose: a question nobody answered
 * has not been handled, and grading it "seen" would read as handled on the
 * surface that matters most, a worker's kanban card. Dismiss it instead.
 */
export async function acknowledgeSignal(api: ApiClient, signalId: string): Promise<void> {
  await api.resolveSignal(signalId, SIGNAL_STATE_ACKNOWLEDGED);
  announceSignalsChanged();
}

/**
 * Close a signal without an answer. Says out loud that no answer is coming,
 * which is the honest close for a question the user will not take — and, for a
 * derived question, what walks its session back off `awaiting_user`.
 */
export async function dismissSignal(api: ApiClient, signalId: string): Promise<void> {
  await api.resolveSignal(signalId, SIGNAL_STATE_DISMISSED);
  announceSignalsChanged();
}
