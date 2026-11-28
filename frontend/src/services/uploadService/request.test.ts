import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertOk, RequestError } from './request';

const FAILED = 'Failed to save case';

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('assertOk', () => {
  it('resolves for an ok response without reading the body', async () => {
    const response = new Response('{"x":1}', { status: 200 });
    await expect(assertOk(response, FAILED)).resolves.toBeUndefined();
    expect(response.bodyUsed).toBe(false);
  });

  it('throws a RequestError for a failed response', async () => {
    await expect(assertOk(json({ detail: 'x' }, 500), FAILED)).rejects.toBeInstanceOf(RequestError);
  });
});

describe('RequestError.fromResponse', () => {
  it('keeps the status and the parsed detail, and names itself', async () => {
    const error = await RequestError.fromResponse(json({ detail: 'Cancel it first.' }, 409), FAILED);
    expect(error.status).toBe(409);
    expect(error.detail).toBe('Cancel it first.');
    expect(error.name).toBe('RequestError');
    expect(error).toBeInstanceOf(Error);
  });

  it.each([400, 409])('shows the backend sentence for a %i', async (status) => {
    const error = await RequestError.fromResponse(json({ detail: 'Document is locked.' }, status), FAILED);
    expect(error.message).toBe('Document is locked.');
  });

  it.each([400, 409])('falls back to the generic message for a %i without a string detail', async (status) => {
    const list = await RequestError.fromResponse(json({ detail: [{ msg: 'bad' }] }, status), FAILED);
    expect(list.message).toMatch(/^Failed to save case\. Something went wrong on our side/);
    expect(list.detail).toEqual([{ msg: 'bad' }]);

    const empty = await RequestError.fromResponse(json({ detail: '' }, status), FAILED);
    expect(empty.message).toMatch(/^Failed to save case\. Something went wrong/);
  });

  it('tells the officer to sign in again on a 401', async () => {
    const error = await RequestError.fromResponse(json({ detail: 'Not authenticated' }, 401), FAILED);
    expect(error.message).toBe('Your session has expired. Sign in again.');
  });

  it('says the case or document is gone on a 404', async () => {
    const error = await RequestError.fromResponse(json({ detail: 'Not found' }, 404), FAILED);
    expect(error.message).toBe('This case or document no longer exists.');
  });

  it.each([500, 502, 503, 0])('words a %i as a problem on our side', async (status) => {
    // Response.error() is how authFetch hands on "no response"; its status is 0.
    const response = status === 0 ? Response.error() : json({ detail: 'boom' }, status);
    const error = await RequestError.fromResponse(response, FAILED);
    expect(error.status).toBe(status);
    expect(error.message).toBe(
      `${FAILED}. Something went wrong on our side; try again, and tell the team if it keeps happening.`,
    );
  });

  it('does not double the full stop of the call message', async () => {
    const error = await RequestError.fromResponse(json({}, 500), 'Failed to save case.');
    expect(error.message.startsWith('Failed to save case. Something')).toBe(true);
  });

  it('lets byStatus replace the message for one status, even a 401', async () => {
    const error = await RequestError.fromResponse(json({ detail: 'crash' }, 502), FAILED, {
      502: 'The detection run crashed.',
      401: 'Custom 401',
    });
    expect(error.message).toBe('The detection run crashed.');
    const other = await RequestError.fromResponse(json({}, 500), FAILED, { 502: 'The detection run crashed.' });
    expect(other.message).not.toBe('The detection run crashed.');
    const unauthorised = await RequestError.fromResponse(json({}, 401), FAILED, { 401: 'Custom 401' });
    expect(unauthorised.message).toBe('Custom 401');
  });

  it('leaves detail undefined for a body that is not JSON, and still maps the status', async () => {
    const error = await RequestError.fromResponse(new Response('<html>Bad Gateway</html>', { status: 502 }), FAILED);
    expect(error.detail).toBeUndefined();
    expect(error.message).toMatch(/Something went wrong on our side/);
  });

  it('leaves detail undefined for JSON without a detail key', async () => {
    const error = await RequestError.fromResponse(json({ message: 'nope' }, 400), FAILED);
    expect(error.detail).toBeUndefined();
    expect(error.message).toMatch(/Something went wrong on our side/);
  });

  it('logs the raw body with the message and status', async () => {
    await RequestError.fromResponse(new Response('raw body', { status: 500 }), FAILED);
    expect(console.error).toHaveBeenCalledWith(`${FAILED} (500):`, 'raw body');
  });
});
