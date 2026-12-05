import type { ApiClient } from '../net/ApiClient.js';
import type { HarnessConfig, SessionConfig } from '../net/types.js';
import type { ChatStoreApi } from './ChatStore.js';

/**
 * Change a live session's model, effort or disabled tools, and keep the cached
 * `ManagedSessionDetail.harnessConfig` equal to what the server saved.
 *
 * The cached `harnessConfig` is what `useManagedSession` hands the model and effort
 * pickers, so it has to follow every change. Before this, a change left it at the value
 * loaded when the session was opened: the picker held the new choice in its own state,
 * and once that state outlived the session it was picked in, a second session with the
 * same saved model showed the first session's pick while running its own model.
 *
 * - **Accepted:** the server's answer is the whole session record after the change, so
 *   its `harness_config` replaces the cached one. An answer with none is a broken
 *   contract and throws, rather than leaving the cache at a value the server has moved
 *   past.
 * - **Refused:** the server may still have saved it. A 409 means it saved the change but
 *   could not hand it to the running process (the next start picks it up), while a 400
 *   saved nothing. So the saved settings are read back from `GET /sessions/{id}` and put
 *   in the cache, and the refusal is rethrown. If that read fails too, the thrown error
 *   names both failures.
 *
 * Kept out of the hook so tests exercise it directly, as `changeSessionPermissionState`
 * is.
 */
export async function changeSessionConfig(
  deps: { store: ChatStoreApi; api: ApiClient },
  sessionId: string,
  config: SessionConfig,
): Promise<void> {
  const { store, api } = deps;
  let saved: HarnessConfig | null;
  try {
    saved = await api.setConfig(sessionId, config);
  } catch (refusal) {
    let savedAfterRefusal: HarnessConfig | null;
    try {
      savedAfterRefusal = (await api.getSessionDetail(sessionId)).harnessConfig;
    } catch (readBackFailure) {
      throw new Error(
        `${messageOf(refusal)}; reading the session's saved settings back also failed: ${messageOf(readBackFailure)}`,
        { cause: refusal },
      );
    }
    replaceCachedHarnessConfig(store, sessionId, savedAfterRefusal);
    throw refusal;
  }
  if (!saved) {
    throw new Error(
      `POST /sessions/${sessionId}/config succeeded, but its answer carried no harness_config to show what was saved`,
    );
  }
  replaceCachedHarnessConfig(store, sessionId, saved);
}

/** Put the server's `harnessConfig` in place of the cached one, whole. A session whose
 *  detail is not cached is left alone: `useManagedSession` fetches it fresh when one is
 *  opened. */
function replaceCachedHarnessConfig(store: ChatStoreApi, sessionId: string, harnessConfig: HarnessConfig | null): void {
  const cached = store.getState().sessionDetail.get(sessionId);
  if (!cached) return;
  store.getState().actions.setSessionDetail(sessionId, { ...cached, harnessConfig });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
