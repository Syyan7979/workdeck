/**
 * Login view component tests: success navigates to the sessions landing
 * (/); failure shows the reference's `.error` box and stays on the form.
 * The fetch stub is test infrastructure and exists only in this file.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LoginView from './LoginView';

function DeepLinkMarker({ testId }: { testId: string }) {
  const location = useLocation();
  return <div data-testid={testId}>{`${location.pathname}${location.search}`}</div>;
}

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderLogin(initialEntry = '/login'): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/login" element={<LoginView />} />
          <Route path="/" element={<div data-testid="wd-landing-marker" />} />
          <Route
            path="/projects/:id"
            element={<DeepLinkMarker testId="wd-deep-link-marker" />}
          />
        </Routes>
      </MemoryRouter>,
    );
  });
}

async function submitPassword(password: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>('#wd-login-password');
  if (input === null) {
    throw new Error('password input missing');
  }
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, password);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    container.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse(204, {}));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

it('navigates to / after a successful login', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/login') {
      return jsonResponse(200, { userId: 'u1' });
    }
    if (url === '/api/v1/auth/session') {
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
    }
    return jsonResponse(404, {});
  });

  renderLogin();
  await submitPassword('g1-test-password');

  expect(container.querySelector('[data-testid="wd-landing-marker"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="wd-login-error"]')).toBeNull();
});

it('shows the server error and stays on the login form when the password is wrong', async () => {
  fetchMock.mockResolvedValue(
    jsonResponse(401, {
      error: { code: 'AUTH_REQUIRED', message: 'Incorrect password.', retryable: false, requestId: 'req-1' },
    }),
  );

  renderLogin();
  await submitPassword('wrong-password');

  const error = container.querySelector('[data-testid="wd-login-error"]');
  expect(error).not.toBeNull();
  expect(error?.textContent).toBe('Incorrect password.');
  expect(container.querySelector('[data-testid="wd-landing-marker"]')).toBeNull();
  // The form is usable again for a retry.
  const submit = container.querySelector<HTMLButtonElement>('[data-testid="wd-login-submit"]');
  expect(submit?.disabled).toBe(false);
});

it('shows a safe generic error when the server response is malformed', async () => {
  fetchMock.mockResolvedValue(new Response('not json', { status: 500 }));

  renderLogin();
  await submitPassword('anything');

  const error = container.querySelector('[data-testid="wd-login-error"]');
  expect(error).not.toBeNull();
  // Safe fallback message — never the raw non-JSON response body.
  expect(error?.textContent).toBe('Request failed (500).');
});

it('returns to a safe same-origin next deep link after login', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/login') {
      return jsonResponse(200, { userId: 'u1' });
    }
    if (url === '/api/v1/auth/session') {
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
    }
    return jsonResponse(404, {});
  });

  renderLogin('/login?next=%2Fprojects%2Fp1%3Fterminal%3Dt2%26event%3De1');
  await submitPassword('g1-test-password');

  expect(container.querySelector('[data-testid="wd-deep-link-marker"]')?.textContent).toBe(
    '/projects/p1?terminal=t2&event=e1',
  );
  expect(container.querySelector('[data-testid="wd-landing-marker"]')).toBeNull();
});

it.each(['%2F%2Fevil.example%2Fpath', 'https%3A%2F%2Fevil.example%2Fpath'])(
  'falls back to / for a malicious next value (%s)',
  async (unsafeNext) => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/login') {
        return jsonResponse(200, { userId: 'u1' });
      }
      if (url === '/api/v1/auth/session') {
        return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
      }
      return jsonResponse(404, {});
    });

    renderLogin(`/login?next=${unsafeNext}`);
    await submitPassword('g1-test-password');

    expect(container.querySelector('[data-testid="wd-landing-marker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="wd-deep-link-marker"]')).toBeNull();
  },
);
