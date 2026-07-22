import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  BadRequestError,
  extractCredentials,
  getRecordType,
  parseAllowedNames,
  type Env,
} from './index';

const env = { CF_DNS_API_TOKEN: 'cf-token' } as Env;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getRecordType', () => {
  it('returns A for IPv4', () => {
    expect(getRecordType('203.0.113.10')).toBe('A');
  });

  it('returns AAAA for IPv6', () => {
    expect(getRecordType('2001:db8::1')).toBe('AAAA');
  });
});

describe('parseAllowedNames', () => {
  it('splits, trims and drops empties', () => {
    expect(parseAllowedNames(' a.example.com , b.example.com,,')).toEqual([
      'a.example.com',
      'b.example.com',
    ]);
  });

  it('returns empty array for empty input', () => {
    expect(parseAllowedNames('')).toEqual([]);
  });
});

function postRequest(body: string, token = 'secret'): Request {
  return new Request('https://ddns.example.com/update', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body,
  });
}

function basicRequest(raw: string, method = 'GET'): Request {
  return new Request('https://ddns.example.com/update', {
    method,
    headers: { Authorization: `Basic ${btoa(raw)}` },
  });
}

describe('extractCredentials', () => {
  it('accepts POST + Bearer with name in JSON body', async () => {
    const creds = await extractCredentials(postRequest('{"name":"nas.example.com"}'));
    expect(creds).toEqual({ name: 'nas.example.com', token: 'secret' });
  });

  it('rejects Bearer on non-POST requests', async () => {
    const req = new Request('https://ddns.example.com/update', {
      method: 'GET',
      headers: { Authorization: 'Bearer secret' },
    });
    expect(await extractCredentials(req)).toBeNull();
  });

  it('throws BadRequestError for malformed JSON body', async () => {
    await expect(extractCredentials(postRequest('not json'))).rejects.toBeInstanceOf(
      BadRequestError
    );
  });

  it('throws BadRequestError when JSON body has no name', async () => {
    await expect(extractCredentials(postRequest('{"foo":1}'))).rejects.toBeInstanceOf(
      BadRequestError
    );
  });

  it('accepts GET + Basic auth with name:token', async () => {
    const creds = await extractCredentials(basicRequest('nas.example.com:secret'));
    expect(creds).toEqual({ name: 'nas.example.com', token: 'secret' });
  });

  it('rejects Basic auth on non-GET requests', async () => {
    expect(await extractCredentials(basicRequest('nas.example.com:secret', 'POST'))).toBeNull();
  });

  it('rejects malformed Basic payloads', async () => {
    const badBase64 = new Request('https://ddns.example.com/update', {
      method: 'GET',
      headers: { Authorization: 'Basic !!!' },
    });
    expect(await extractCredentials(badBase64)).toBeNull();
    expect(await extractCredentials(basicRequest('no-colon-here'))).toBeNull();
  });

  it('returns null without an Authorization header', async () => {
    expect(await extractCredentials(new Request('https://ddns.example.com/update'))).toBeNull();
  });
});

function stubZoneFetch(pages: { id: string; name: string }[][]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get('page') ?? '1');
    const result = pages[page - 1] ?? [];
    return new Response(JSON.stringify({ success: true, errors: [], result }), {
      status: 200,
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('findZoneId', () => {
  async function freshModule() {
    vi.resetModules();
    return await import('./index');
  }

  it('picks the longest matching zone suffix', async () => {
    stubZoneFetch([
      [
        { id: 'zone-apex', name: 'example.com' },
        { id: 'zone-sub', name: 'sub.example.com' },
      ],
    ]);
    const { findZoneId } = await freshModule();
    expect(await findZoneId(env, 'a.sub.example.com')).toBe('zone-sub');
    expect(await findZoneId(env, 'a.example.com')).toBe('zone-apex');
  });

  it('applies longest match on cache hits too', async () => {
    const fetchMock = stubZoneFetch([
      [
        { id: 'zone-apex', name: 'example.com' },
        { id: 'zone-sub', name: 'sub.example.com' },
      ],
    ]);
    const { findZoneId } = await freshModule();
    expect(await findZoneId(env, 'x.example.com')).toBe('zone-apex');
    fetchMock.mockRejectedValue(new Error('must be served from cache'));
    expect(await findZoneId(env, 'a.sub.example.com')).toBe('zone-sub');
  });

  it('paginates through the zone list', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      id: `zone-${i}`,
      name: `z${i}.example.com`,
    }));
    const fetchMock = stubZoneFetch([page1, [{ id: 'zone-target', name: 'target.example.com' }]]);
    const { findZoneId } = await freshModule();
    expect(await findZoneId(env, 'nas.target.example.com')).toBe('zone-target');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null when no zone matches', async () => {
    stubZoneFetch([[{ id: 'zone-apex', name: 'example.com' }]]);
    const { findZoneId } = await freshModule();
    expect(await findZoneId(env, 'other.org')).toBeNull();
  });
});
