import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiBaseUrl, apiInit, authFetch, forgetSignIn, getUsername, isSignedIn, rememberSignIn, signOut,
} from './api';

// Node's own file-less localStorage shadows jsdom's in unit tests, so each test gets an in-memory one.
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => { items.delete(key); },
    setItem: (key, value) => { items.set(key, String(value)); },
  };
}

const realLocation = window.location;
let assign: ReturnType<typeof vi.fn>;

function atPath(pathname: string) {
  assign = vi.fn();
  Object.defineProperty(window, 'location', { configurable: true, value: { pathname, assign } });
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  atPath('/cases');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
});

describe('apiInit', () => {
  it('sends the session cookie and the CSRF header on every call', () => {
    const init = apiInit();
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('X-Requested-With')).toBe('fetch');
  });

  it('keeps the caller\'s own options and headers', () => {
    const init = apiInit({ method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    const headers = new Headers(init.headers);
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('X-Requested-With')).toBe('fetch');
  });

  it('cannot be talked out of credentials: include', () => {
    expect(apiInit({ credentials: 'omit' }).credentials).toBe('include');
  });
});

describe('the signed-in officer (display only)', () => {
  it('is remembered and forgotten', () => {
    expect(isSignedIn()).toBe(false);
    rememberSignIn('alice');
    expect(getUsername()).toBe('alice');
    expect(isSignedIn()).toBe(true);
    forgetSignIn();
    expect(getUsername()).toBeNull();
  });

  it('reads as signed out when storage is unavailable', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    expect(getUsername()).toBeNull();
    expect(isSignedIn()).toBe(false);
  });
});

describe('authFetch', () => {
  it('calls the API base URL with the cookie and the CSRF header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await authFetch('/cases', { method: 'POST' });

    expect(response.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${apiBaseUrl}/cases`);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('X-Requested-With')).toBe('fetch');
  });

  it('on a 401 forgets the officer and goes to the login page', async () => {
    rememberSignIn('alice');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));

    const response = await authFetch('/cases');

    expect(response.status).toBe(401);
    expect(getUsername()).toBeNull();
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('on a 401 already on the login page does not redirect again', async () => {
    atPath('/login');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));

    await authFetch('/auth/login');

    expect(assign).not.toHaveBeenCalled();
  });

  it('keeps the officer signed in on other failures', async () => {
    rememberSignIn('alice');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 500 })));

    expect((await authFetch('/cases')).status).toBe(500);
    expect(getUsername()).toBe('alice');
    expect(assign).not.toHaveBeenCalled();
  });

  it('turns no response (server down) into a failed response, logged, instead of throwing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    const response = await authFetch('/cases');

    expect(response.type).toBe('error');
    expect(response.status).toBe(0);
    expect(logged).toHaveBeenCalledWith('No response from %s:', '/cases', expect.any(TypeError));
  });

  it('still throws an abort, so the caller can tell it apart', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError')));

    await expect(authFetch('/cases')).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('signOut', () => {
  it('asks the backend to clear the cookie, then forgets the officer', async () => {
    rememberSignIn('alice');
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    await signOut();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${apiBaseUrl}/auth/logout`);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(getUsername()).toBeNull();
  });

  it('forgets the officer even when the backend can\'t be reached', async () => {
    rememberSignIn('alice');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    await signOut();

    expect(getUsername()).toBeNull();
  });
});
