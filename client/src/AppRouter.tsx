import { useEffect, useState, useSyncExternalStore } from 'preact/compat';
import { App } from './Application';
import { useRecordedGame } from './RecordedGame';
import type { Controller } from './controller';
import { recordedGameId, type ReviewPlayers } from './routes';

const subscribe = (listener: () => void) => {
  window.addEventListener('popstate', listener);
  return () => window.removeEventListener('popstate', listener);
};
const noSubscription = () => () => {};

type InitializeController = () => Promise<Controller>;

function useLiveController(initializeController: InitializeController, enabled: boolean) {
  const [controller, setController] = useState<Controller | null>(null);
  const active = enabled || !!controller;
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let live: Controller | undefined;
    const hide = () => { live?.dispose(); };
    const flush = () => {
      if (document.visibilityState === 'hidden') void live?.session.networkLog.flush();
    };
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', flush);
    void initializeController().then(c => {
      if (disposed) { c.dispose(); return; }
      live = c;
      setController(c);
    });
    return () => {
      disposed = true;
      hide();
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', flush);
    };
  }, [initializeController, active]);
  return controller;
}

export function AppRouter({ initializeController }: { initializeController: InitializeController }) {
  const path = useSyncExternalStore(subscribe, () => location.pathname);
  const id = recordedGameId(path);
  const live = useLiveController(initializeController, !id);
  const canLoadPlayerInfo = useSyncExternalStore(live?.subscribe ?? noSubscription,
    () => live?.session.canLoadPlayerInfo ?? false);
  // Start both cards as soon as the history entry supplies IDs, alongside the SGF load.
  const players: ReviewPlayers | undefined = id ? history.state?.reviewPlayers : undefined;
  const black = players?.[1], white = players?.[2];
  useEffect(() => {
    if (!canLoadPlayerInfo || !live?.session.canLoadPlayerInfo) return;
    for (const uid of [black, white]) {
      if (uid) live.session.playerInfo.prefetch(uid, '');
    }
  }, [id, live, canLoadPlayerInfo, black, white]);
  const record = useRecordedGame(id, live?.preparedArchive);
  // Keep the current board mounted until the archive controller is ready.
  // Both sources render through the same App, so the handoff preserves its DOM.
  const controller = id ? record.controller ?? live : live;
  // The history entry supplies IDs, but only this tab's live controller can load cards.
  const reviewProfiles = live && players && record.controller ? { controller: live, players } : undefined;
  return controller ? <App controller={controller} recordError={id ? record.error || undefined : undefined}
    reviewProfiles={reviewProfiles} /> : null;
}
