import { useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError, login } from '../api/client';
import { safeNextPath } from '../auth/returnTo';

/**
 * Single-user password sign-in (POST /auth/login). Styled exclusively with
 * the reference's existing classes (original.css): dialog-backdrop on the
 * charcoal page, dialog chrome, `.field` and the `.error` failure box.
 */
export default function LoginView() {
  const navigate = useNavigate();
  const location = useLocation();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextParam = new URLSearchParams(location.search).get('next');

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
      navigate(safeNextPath(nextParam), { replace: true });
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
      </section>
    </div>
  );
}
