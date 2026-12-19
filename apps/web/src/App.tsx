import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState, type ReactElement } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { fetchSession } from './api/client';
import { buildLoginRedirect } from './auth/returnTo';
import SettingsDialog from './components/settings/SettingsDialog';
import LandingPage from './views/landing/LandingPage';
import LoginView from './views/LoginView';
import WorkspacePage from './views/workspace/WorkspacePage';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

type SessionState = 'unknown' | 'authenticated' | 'anonymous';

/** Probe GET /auth/session once; 401 means anonymous (no redirect here). */
function useSessionProbe(): SessionState {
  const [state, setState] = useState<SessionState>('unknown');
  useEffect(() => {
    let cancelled = false;
    void fetchSession()
      .then((session) => {
        if (!cancelled) {
          setState(session !== null ? 'authenticated' : 'anonymous');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState('anonymous');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/** Route guard: unauthenticated routes redirect to /login preserving path+query. */
function RequireAuth({ children }: { children: ReactElement }) {
  const session = useSessionProbe();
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
