/**
 * Login view component tests: session probing before login, success navigating
 * to the sessions landing/deep link, failure showing the reference's `.error`
 * box and staying on the form, and transient probe errors offering retry.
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

const unauthenticatedBody = {
  error: {
    code: 'AUTH_REQUIRED',
    message: 'Authentication required.',
    retryable: false,
    requestId: 'req-anon',
  },
};

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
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
  await settle();
}

/** Anonymous session on mount, then a valid session after login succeeds. */
function mockAnonymousThenLoggedIn(): void {
  let sessionProbes = 0;
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      sessionProbes += 1;
      if (sessionProbes === 1) {
        return jsonResponse(401, unauthenticatedBody);
      }
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-1' });
    }
    if (url === '/api/v1/auth/login') {
      return jsonResponse(200, { userId: 'u1' });
    }
    return jsonResponse(404, {});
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

it('stays on the login form with no session and navigates to / after a successful login', async () => {
  mockAnonymousThenLoggedIn();

  renderLogin();
  await settle();

  // Initial 401 probe leaves the user on the usable login form.
  expect(container.querySelector('#wd-login-password')).not.toBeNull();
  expect(container.querySelector('[data-testid="wd-login-error"]')).toBeNull();

  await submitPassword('g1-test-password');

  expect(container.querySelector('[data-testid="wd-landing-marker"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="wd-login-error"]')).toBeNull();
});

it('navigates away without showing or submitting the form when a valid session already exists', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      return jsonResponse(200, { userId: 'u1', csrfToken: 'csrf-existing' });
    }
    return jsonResponse(404, {});
  });

  renderLogin('/login?next=%2Fprojects%2Fp1%3Fterminal%3Dt2');
  await settle();

  expect(container.querySelector('[data-testid="wd-deep-link-marker"]')?.textContent).toBe(
    '/projects/p1?terminal=t2',
  );
  expect(container.querySelector('#wd-login-password')).toBeNull();
  const calledUrls = (fetchMock.mock.calls as unknown as Array<[string]>).map(([url]) => url);
  expect(calledUrls).not.toContain('/api/v1/auth/login');
});

it('shows a retry state when the session probe fails transiently instead of the form', async () => {
  let sessionProbes = 0;
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      sessionProbes += 1;
      if (sessionProbes === 1) {
        return jsonResponse(429, {
          error: {
            code: 'RATE_LIMITED',
            message: 'Rate limit exceeded; retry after 1 second.',
            retryable: true,
            requestId: 'req-429',
          },
        });
      }
      return jsonResponse(401, unauthenticatedBody);
    }
    return jsonResponse(404, {});
  });

  renderLogin();
  await settle();

  expect(container.querySelector('#wd-login-password')).toBeNull();
  expect(container.querySelector('[data-testid="wd-login-session-error"]')?.textContent).toContain(
    'Rate limit exceeded',
  );

  const retry = container.querySelector<HTMLButtonElement>('[data-testid="wd-login-retry"]');
  expect(retry).not.toBeNull();
  await act(async () => {
    retry?.click();
  });
  await settle();

  expect(sessionProbes).toBe(2);
  expect(container.querySelector('#wd-login-password')).not.toBeNull();
});

it('shows the server error and stays on the login form when the password is wrong', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      return jsonResponse(401, unauthenticatedBody);
    }
    if (url === '/api/v1/auth/login') {
      return jsonResponse(401, {
        error: {
          code: 'AUTH_REQUIRED',
          message: 'Incorrect password.',
          retryable: false,
          requestId: 'req-1',
        },
      });
    }
    return jsonResponse(404, {});
  });

  renderLogin();
  await settle();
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
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/v1/auth/session') {
      return jsonResponse(401, unauthenticatedBody);
    }
    if (url === '/api/v1/auth/login') {
      return new Response('not json', { status: 500 });
    }
    return jsonResponse(404, {});
  });

  renderLogin();
  await settle();
  await submitPassword('anything');

  const error = container.querySelector('[data-testid="wd-login-error"]');
  expect(error).not.toBeNull();
  // Safe fallback message — never the raw non-JSON response body.
  expect(error?.textContent).toBe('Request failed (500).');
});

it('returns to a safe same-origin next deep link after login', async () => {
  mockAnonymousThenLoggedIn();

  renderLogin('/login?next=%2Fprojects%2Fp1%3Fterminal%3Dt2%26event%3De1');
  await settle();
  await submitPassword('g1-test-password');

  expect(container.querySelector('[data-testid="wd-deep-link-marker"]')?.textContent).toBe(
    '/projects/p1?terminal=t2&event=e1',
  );
  expect(container.querySelector('[data-testid="wd-landing-marker"]')).toBeNull();
});

it.each(['%2F%2Fevil.example%2Fpath', 'https%3A%2F%2Fevil.example%2Fpath'])(
  'falls back to / for a malicious next value (%s)',
  async (unsafeNext) => {
    mockAnonymousThenLoggedIn();

    renderLogin(`/login?next=${unsafeNext}`);
    await settle();
    await submitPassword('g1-test-password');

    expect(container.querySelector('[data-testid="wd-landing-marker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="wd-deep-link-marker"]')).toBeNull();
  },
);
