import { useEffect, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError, fetchSession, login } from '../api/client';
import { safeNextPath } from '../auth/returnTo';

type ProbeState = 'checking' | 'anonymous' | 'error';

/**
 * Single-user password sign-in (POST /auth/login). Styled exclusively with
 * the reference's existing classes (original.css): dialog-backdrop on the
 * charcoal page, dialog chrome, `.field` and the `.error` failure box.
 *
 * On mount the session is probed before showing the form: an existing valid
 * session navigates straight to the safe return path instead of triggering
 * the CSRF-protected login POST with a null token, and a transient probe
 * failure shows a retry state instead of silently continuing.
 */
export default function LoginView() {
  const navigate = useNavigate();
  const location = useLocation();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<ProbeState>('checking');
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const nextParam = new URLSearchParams(location.search).get('next');
  const destination = safeNextPath(nextParam);

  useEffect(() => {
    let cancelled = false;
    void fetchSession()
      .then((session) => {
        if (cancelled) {
          return;
        }
        if (session !== null) {
          // Existing valid session: leave /login without submitting the form.
          navigate(destination, { replace: true });
          return;
        }
        setProbe('anonymous');
      })
      .catch((cause: unknown) => {
        if (cancelled) {
          return;
        }
        setProbeError(
          cause instanceof ApiError
            ? cause.message
            : 'Unable to reach the server. Check your connection and try again.',
        );
        setProbe('error');
      });
    return () => {
      cancelled = true;
    };
  }, [destination, navigate, probeAttempt]);

  const retryProbe = () => {
    setProbeError(null);
    setProbe('checking');
    setProbeAttempt((attempt) => attempt + 1);
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || password.length === 0) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await login(password);
      // Only return to a safe same-origin path; malicious next falls back to /.
      navigate(destination, { replace: true });
    } catch (cause) {
      // Safe server-provided message (AUTH_REQUIRED etc.), never raw stderr.
      setError(
        cause instanceof ApiError
          ? cause.message
          : 'Sign-in failed. Check the server and try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-backdrop" data-testid="wd-login">
      <section className="dialog" role="dialog" aria-modal="true" aria-label="Sign in">
        <div className="dialog-head">
          <h2>Sign in</h2>
        </div>
        {probe === 'checking' && (
          <div className="dialog-body">
            <div className="hint" data-testid="wd-login-checking">
              Checking session…
            </div>
          </div>
        )}
        {probe === 'error' && (
          <>
            <div className="dialog-body">
              <div className="error" role="alert" data-testid="wd-login-session-error">
                {probeError ?? 'Unable to check the current session. Try again.'}
              </div>
            </div>
            <div className="dialog-foot">
              <button
                className="primary"
                type="button"
                onClick={retryProbe}
                data-testid="wd-login-retry"
              >
                Retry
              </button>
            </div>
          </>
        )}
        {probe === 'anonymous' && (
          <form onSubmit={onSubmit} noValidate>
            <div className="dialog-body">
              <div className="field">
                <label htmlFor="wd-login-password">Password</label>
                <input
                  id="wd-login-password"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <div className="hint">Workdeck single-user password.</div>
              </div>
              {error !== null && (
                <div className="error" role="alert" data-testid="wd-login-error">
                  {error}
                </div>
              )}
            </div>
            <div className="dialog-foot">
              <button
                className="primary"
                type="submit"
                disabled={busy || password.length === 0}
                data-testid="wd-login-submit"
              >
                {busy ? 'Signing in…' : 'Sign in'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
