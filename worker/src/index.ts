export interface Env {
  CF_DNS_API_TOKEN: string;
  DDNS_TOKEN: string;
  ALLOWED_NAMES: string;
  DDNS_RATE_LIMITER: RateLimit;
}

interface Zone {
  id: string;
  name: string;
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
}

interface CfApiError {
  code: number;
  message: string;
}

interface CfApiResponse<T> {
  success: boolean;
  errors: CfApiError[];
  result: T;
}

const JSON_TYPE = 'application/json';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

export class BadRequestError extends Error {}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': JSON_TYPE },
  });
}

function getClientIP(request: Request): string | null {
  return request.headers.get('CF-Connecting-IP');
}

export function getRecordType(ip: string): 'A' | 'AAAA' {
  return ip.includes(':') ? 'AAAA' : 'A';
}

export function parseAllowedNames(raw: string): string[] {
  return raw
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
}

interface Credentials {
  name: string;
  token: string;
}

export async function extractCredentials(request: Request): Promise<Credentials | null> {
  const auth = request.headers.get('Authorization') || '';

  // POST + Bearer: token in header, name in JSON body
  if (auth.toLowerCase().startsWith('bearer ')) {
    if (request.method !== 'POST') return null;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new BadRequestError('request body is not valid JSON');
    }

    const rawName =
      typeof body === 'object' && body !== null && 'name' in body
        ? (body as { name: unknown }).name
        : undefined;

    if (typeof rawName !== 'string' || !rawName.trim()) {
      throw new BadRequestError('request body must contain a string "name" field');
    }

    const name = rawName.trim();
    const token = auth.slice('Bearer '.length).trim();

    return token ? { name, token } : null;
  }

  // GET + Basic Auth: name:token in Authorization header
  if (auth.toLowerCase().startsWith('basic ')) {
    if (request.method !== 'GET') return null;

    const base64 = auth.slice('Basic '.length).trim();
    let decoded: string;
    try {
      decoded = atob(base64);
    } catch {
      return null;
    }

    const colonIndex = decoded.indexOf(':');
    if (colonIndex === -1) return null;

    const name = decoded.slice(0, colonIndex).trim();
    const token = decoded.slice(colonIndex + 1);

    return name && token ? { name, token } : null;
  }

  return null;
}

function cfHeaders(env: Env): Record<string, string> {
  return {
    Authorization: `Bearer ${env.CF_DNS_API_TOKEN}`,
    'Content-Type': JSON_TYPE,
  };
}

let zoneCache: Map<string, { id: string; expiresAt: number }> | null = null;
const ZONE_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function findLongestZoneMatch(
  name: string,
  cache: Map<string, { id: string }>
): { id: string } | null {
  let matched: { id: string } | null = null;
  let matchedName: string | null = null;

  for (const [zoneName, entry] of cache.entries()) {
    if (name === zoneName || name.endsWith(`.${zoneName}`)) {
      if (!matchedName || zoneName.length > matchedName.length) {
        matched = entry;
        matchedName = zoneName;
      }
    }
  }

  return matched;
}

export async function findZoneId(env: Env, name: string): Promise<string | null> {
  zoneCache ??= new Map();

  const now = Date.now();
  for (const [zoneName, entry] of zoneCache.entries()) {
    if (entry.expiresAt < now) {
      zoneCache.delete(zoneName);
    }
  }

  const cachedMatch = findLongestZoneMatch(name, zoneCache);
  if (cachedMatch) {
    return cachedMatch.id;
  }

  const zones: Zone[] = [];
  let page = 1;
  for (;;) {
    const url = new URL(`${CF_API_BASE}/zones`);
    url.searchParams.set('per_page', '50');
    url.searchParams.set('page', String(page));

    const response = await fetch(url.toString(), { headers: cfHeaders(env) });
    const batch = await parseCfResponse<Zone[]>(response, 'zone list');

    if (!Array.isArray(batch)) {
      throw new Error('zone list failed: unexpected result shape');
    }

    zones.push(...batch);
    if (batch.length < 50) break;
    page++;
  }

  for (const zone of zones) {
    zoneCache.set(zone.name, { id: zone.id, expiresAt: now + ZONE_CACHE_TTL_MS });
  }

  return findLongestZoneMatch(name, zoneCache)?.id ?? null;
}

async function parseCfResponse<T>(response: Response, operation: string): Promise<T> {
  let data: CfApiResponse<T>;
  try {
    data = (await response.json()) as CfApiResponse<T>;
  } catch {
    console.error(
      JSON.stringify({ operation, status: response.status, error: 'non-json response' })
    );
    throw new Error(`${operation} failed: non-json response (status ${response.status})`);
  }

  if (!response.ok || !data.success) {
    console.error(
      JSON.stringify({ operation, status: response.status, errors: data.errors })
    );
    throw new Error(`${operation} failed (status ${response.status})`);
  }

  return data.result;
}

async function listRecords(
  env: Env,
  zoneId: string,
  name: string,
  type: 'A' | 'AAAA'
): Promise<DnsRecord[]> {
  const url = new URL(`${CF_API_BASE}/zones/${zoneId}/dns_records`);
  url.searchParams.set('type', type);
  url.searchParams.set('name', name);
  url.searchParams.set('per_page', '100');

  const response = await fetch(url.toString(), { headers: cfHeaders(env) });
  const result = await parseCfResponse<DnsRecord[]>(response, 'dns list');

  if (!Array.isArray(result)) {
    throw new Error('dns list failed: unexpected result shape');
  }

  return result;
}

async function createRecord(
  env: Env,
  zoneId: string,
  type: 'A' | 'AAAA',
  name: string,
  ip: string
): Promise<void> {
  const response = await fetch(`${CF_API_BASE}/zones/${zoneId}/dns_records`, {
    method: 'POST',
    headers: cfHeaders(env),
    body: JSON.stringify({ type, name, content: ip, ttl: 120, proxied: false }),
  });
  await parseCfResponse<DnsRecord>(response, 'dns create');
}

async function patchRecord(env: Env, zoneId: string, recordId: string, ip: string): Promise<void> {
  const response = await fetch(
    `${CF_API_BASE}/zones/${zoneId}/dns_records/${recordId}`,
    {
      method: 'PATCH',
      headers: cfHeaders(env),
      body: JSON.stringify({ content: ip }),
    }
  );
  await parseCfResponse<DnsRecord>(response, 'dns update');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return jsonResponse(405, { error: 'method not allowed' });
      }

      // Rate limit before auth so bad-token probes also count against the quota
      const rateLimitKey = getClientIP(request) ?? 'unknown';
      const { success: withinRateLimit } = await env.DDNS_RATE_LIMITER.limit({
        key: rateLimitKey,
      });
      if (!withinRateLimit) {
        return jsonResponse(429, { error: 'rate limit exceeded' });
      }

      const credentials = await extractCredentials(request);
      if (!credentials || credentials.token !== env.DDNS_TOKEN) {
        return jsonResponse(401, { error: 'unauthorized' });
      }

      const requestedName = credentials.name;
      const allowedNames = parseAllowedNames(env.ALLOWED_NAMES || '');
      if (!allowedNames.includes(requestedName)) {
        return jsonResponse(403, { error: 'name not allowed' });
      }

      const ip = getClientIP(request);
      if (!ip) {
        return jsonResponse(400, { error: 'cannot detect client ip' });
      }

      const type = getRecordType(ip);

      const zoneId = await findZoneId(env, requestedName);
      if (!zoneId) {
        return jsonResponse(400, { error: 'cannot find matching cloudflare zone' });
      }

      const records = await listRecords(env, zoneId, requestedName, type);

      if (records.length === 0) {
        await createRecord(env, zoneId, type, requestedName, ip);
        return jsonResponse(200, { status: 'created', name: requestedName, type, ip });
      }

      const staleRecords = records.filter((record) => record.content !== ip);
      if (staleRecords.length === 0) {
        return jsonResponse(200, {
          status: 'unchanged',
          name: requestedName,
          type,
          ip,
        });
      }

      for (const record of staleRecords) {
        await patchRecord(env, zoneId, record.id, ip);
      }

      return jsonResponse(200, {
        status: 'updated',
        name: requestedName,
        type,
        ip,
        records_updated: staleRecords.length,
      });
    } catch (error) {
      if (error instanceof BadRequestError) {
        return jsonResponse(400, { error: error.message });
      }
      console.error(
        JSON.stringify({
          operation: 'ddns handler',
          error: error instanceof Error ? error.message : String(error),
        })
      );
      return jsonResponse(502, { error: 'internal error' });
    }
  },
};
