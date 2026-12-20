import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { ApiError, fetchSession } from './api/client';
import { buildLoginRedirect } from './auth/returnTo';
import SettingsDialog from './components/settings/SettingsDialog';
import LandingPage from './views/landing/LandingPage';
import LoginView from './views/LoginView';
import WorkspacePage from './views/workspace/WorkspacePage';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

type SessionState = 'unknown' | 'authenticated' | 'anonymous' | 'error';

interface SessionProbe {
  state: SessionState;
  retry: () => void;
}

/**
 * Probe GET /auth/session; only 401/null means anonymous (no redirect here).
 * Rate-limit, network and server failures stay in an error state so the
 * guard can offer a retry without throwing away a valid session cookie.
 */
function useSessionProbe(): SessionProbe {
  const [state, setState] = useState<SessionState>('unknown');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void fetchSession()
      .then((session) => {
        if (!cancelled) {
          setState(session !== null ? 'authenticated' : 'anonymous');
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          setState('anonymous');
        } else {
          setState('error');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);
  const retry = useCallback(() => {
    setState('unknown');
    setAttempt((value) => value + 1);
  }, []);
  return { state, retry };
}

/** Route guard: unauthenticated routes redirect to /login preserving path+query. */
function RequireAuth({ children }: { children: ReactElement }) {
  const { state: session, retry } = useSessionProbe();
  const location = useLocation();
  if (session === 'unknown') {
    return null;
  }
  if (session === 'anonymous') {
    return (
      <Navigate
        to={buildLoginRedirect(`${location.pathname}${location.search}`)}
        replace
      />
    );
  }
  if (session === 'error') {
    return (
      <div className="dialog-backdrop" data-testid="wd-session-error">
        <section
          className="dialog"
          role="alertdialog"
          aria-modal="true"
          aria-label="Unable to check session"
        >
          <div className="dialog-head">
            <h2>Unable to check session</h2>
          </div>
          <div className="dialog-body">
            <div className="error" role="alert" data-testid="wd-session-error-message">
              The server could not be reached to verify your session. Check your
              connection and try again.
            </div>
          </div>
          <div className="dialog-foot">
            <button
              className="primary"
              type="button"
              onClick={retry}
              data-testid="wd-session-retry"
            >
              Retry
            </button>
          </div>
        </section>
      </div>
    );
  }
  return children;
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        {/* Store-driven global settings dialog; the workspace only toggles
            the settingsOpen flag, never imports this component. */}
        <SettingsDialog />
        <Routes>
          <Route path="/login" element={<LoginView />} />
          <Route
            path="/"
            element={
              <RequireAuth>
                <LandingPage />
              </RequireAuth>
            }
          />
          <Route
            path="/projects/:id"
            element={
              <RequireAuth>
                <WorkspacePage />
              </RequireAuth>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
