import { describe, it, expect, vi, afterEach } from 'vitest';
import handler, {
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

  it('throws BadRequestError when name is not a string', async () => {
    await expect(extractCredentials(postRequest('{"name":null}'))).rejects.toBeInstanceOf(
      BadRequestError
    );
    await expect(extractCredentials(postRequest('{"name":123}'))).rejects.toBeInstanceOf(
      BadRequestError
    );
  });

  it('returns null when Bearer token is empty', async () => {
    const req = new Request('https://ddns.example.com/update', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' },
      body: '{"name":"nas.example.com"}',
    });
    expect(await extractCredentials(req)).toBeNull();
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

function makeHandlerEnv(overrides: Partial<Env> = {}): Env {
  return {
    CF_DNS_API_TOKEN: 'cf-token',
    DDNS_TOKEN: 'ddns-secret',
    ALLOWED_NAMES: 'nas.example.com,home.example.com',
    DDNS_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  } as Env;
}

function makeHandlerPostRequest(body: string, token = 'ddns-secret'): Request {
  return new Request('https://ddns.example.com/update', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'CF-Connecting-IP': '203.0.113.10',
    },
    body,
  });
}

describe('fetch handler', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns 400 for malformed JSON body', async () => {
    const response = await handler.fetch(makeHandlerPostRequest('not json'), makeHandlerEnv());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'request body is not valid JSON' });
  });

  it('returns 400 for missing name', async () => {
    const response = await handler.fetch(makeHandlerPostRequest('{"foo":1}'), makeHandlerEnv());
    expect(response.status).toBe(400);
  });

  it('returns 400 for non-string name', async () => {
    const response = await handler.fetch(makeHandlerPostRequest('{"name":null}'), makeHandlerEnv());
    expect(response.status).toBe(400);
  });

  it('returns 401 for wrong token', async () => {
    const response = await handler.fetch(
      makeHandlerPostRequest('{"name":"nas.example.com"}', 'wrong-token'),
      makeHandlerEnv()
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 for missing Bearer token', async () => {
    const response = await handler.fetch(
      new Request('https://ddns.example.com/update', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' },
        body: '{"name":"nas.example.com"}',
      }),
      makeHandlerEnv()
    );
    expect(response.status).toBe(401);
  });

  it('returns 403 for non-whitelisted name', async () => {
    const response = await handler.fetch(
      makeHandlerPostRequest('{"name":"other.example.com"}'),
      makeHandlerEnv()
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'name not allowed' });
  });

  it('returns 405 for non-GET/POST methods', async () => {
    const response = await handler.fetch(
      new Request('https://ddns.example.com/update', {
        method: 'PUT',
        headers: { Authorization: 'Bearer ddns-secret' },
      }),
      makeHandlerEnv()
    );
    expect(response.status).toBe(405);
  });

  it('returns 429 when rate limit is exceeded', async () => {
    const response = await handler.fetch(
      makeHandlerPostRequest('{"name":"nas.example.com"}'),
      makeHandlerEnv({
        DDNS_RATE_LIMITER: { limit: async () => ({ success: false }) },
      })
    );
    expect(response.status).toBe(429);
  });

  it('returns 502 when upstream Cloudflare API fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad gateway', { status: 502 }))
    );
    const response = await handler.fetch(
      makeHandlerPostRequest('{"name":"nas.example.com"}'),
      makeHandlerEnv()
    );
    expect(response.status).toBe(502);
  });

  it('returns 200 with created status on successful update', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === '/client/v4/zones') {
          return new Response(
            JSON.stringify({
              success: true,
              errors: [],
              result: [{ id: 'zone-1', name: 'example.com' }],
            }),
            { status: 200 }
          );
        }
        if (url.pathname.endsWith('/dns_records')) {
          return new Response(
            JSON.stringify({ success: true, errors: [], result: [] }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      })
    );

    const response = await handler.fetch(
      makeHandlerPostRequest('{"name":"nas.example.com"}'),
      makeHandlerEnv()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'created',
      name: 'nas.example.com',
      type: 'A',
      ip: '203.0.113.10',
    });
  });
});
