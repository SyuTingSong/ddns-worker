# ddns-worker

A minimal DDNS (Dynamic DNS) service running on Cloudflare Workers. A client on your network (NAS, router, Raspberry Pi, ...) periodically calls the Worker; the Worker detects the client's public IP from the request itself and creates or updates the matching Cloudflare DNS record (A for IPv4, AAAA for IPv6).

Supported client schemes:

- **POST /update** with JSON body and `Authorization: Bearer DDNS_TOKEN` (recommended for scripts)
- **GET /update** with `Authorization: Basic base64(name:DDNS_TOKEN)` (recommended for routers / NAS devices that only support a single URL field)

No client-side Cloudflare credentials, no external IP-echo service required.

## How it works

```mermaid
sequenceDiagram
    participant C as Client (cron / NAS / router)
    participant W as Cloudflare Worker
    participant A as Cloudflare DNS API
    participant D as DNS Record

    alt POST request
        C->>W: POST /update { "name": "nas.example.com" }
        Note over C,W: Authorization: Bearer DDNS_TOKEN
    else GET request
        C->>W: GET /update
        Note over C,W: Authorization: Basic base64(nas.example.com:DDNS_TOKEN)
    end

    W->>W: Validate DDNS_TOKEN
    W->>W: Validate name against ALLOWED_NAMES
    W->>W: Read public IP from CF-Connecting-IP
    W->>A: List / create / patch DNS records
    Note over W,A: Authorization: Bearer CF_DNS_API_TOKEN
    A->>D: Update A or AAAA record
    A-->>W: Result
    W-->>C: { status, name, type, ip }
```

1. Client sends a request to `/update` using one of the supported schemes.
2. Worker validates the token against the `DDNS_TOKEN` secret.
3. Worker validates the name against the `ALLOWED_NAMES` whitelist.
4. Worker reads the client IP from the `CF-Connecting-IP` header (set by the Cloudflare edge, so it cannot be spoofed by the client) and picks record type: `AAAA` if the IP contains `:`, otherwise `A`.
5. Worker lists existing DNS records for that name and type:
   - none exist -> creates the record (with `ttl: 120` and `proxied: false`; both can be adjusted afterwards in the Cloudflare dashboard and will be preserved by later updates)
   - all match the current IP -> returns `unchanged`
   - some differ -> PATCHes only the `content` field of each stale record (existing TTL, proxied flag, comments and tags are preserved)


## Setup

Fork this repo, then configure everything through GitHub Actions secrets — **no source file edits required**.

### 1. Create two Cloudflare API tokens

Create two separate tokens at [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens) using **Custom token → Get started**, to keep deployment and DNS permissions isolated:

| Token | Purpose | Permissions |
|-------|---------|-------------|
| Deploy token | `wrangler deploy` and secret sync | <ul><li>Account: Workers Scripts Edit</li><li>Account: Account Settings Read</li></ul> — an **Account API token** cannot hold user-scoped permissions, which is why `account_id` is pinned in `wrangler.toml`. If you use a user token instead, also add `User: User Details Read` |
| DNS token | Worker runtime DNS updates | <ul><li>Zone: Read</li><li>Zone: DNS Edit</li></ul> (scoped to the specific zones you want to update) |

When creating the DNS token, add each apex domain under **Zone Resources → Include → Specific zone**. The Worker looks up the correct zone automatically from the requested name, so you do not need a `CF_ZONE_ID`.

When creating the deploy token, set **Account Resources → Include → All accounts**. It needs no zone permissions: the Worker's hostname binding is not managed by this repo (see step 4).

### 2. Add GitHub Actions secrets

In your fork, go to **Settings → Secrets and variables → Actions** and add:

| Secret | Value |
|--------|-------|
| `CLOUDFLARE_API_TOKEN` | the deploy token from step 1 |
| `CF_DNS_API_TOKEN` | the DNS token from step 1 |
| `ALLOWED_NAMES` | comma-separated whitelist, e.g. `nas.example.com,home.example.com` |
| `DDNS_TOKEN` | long random token used by the DDNS client as Bearer auth — generate one with `openssl rand -base64 32` |

### 3. Deploy

Push to `main` (or merge a PR to `main`). The included `.github/workflows/deploy.yml` automatically syncs the secrets and deploys the Worker. You can also trigger it manually from **Actions → Deploy Worker → Run workflow**.

Your DDNS endpoint is live at:

```
https://ddns-worker.<your-subdomain>.workers.dev/update
```

Find the exact URL in one of these places:
- **Cloudflare dashboard** → Workers & Pages → `ddns-worker` → copy the URL shown at the top
- **GitHub Actions deploy log** → look for the line ending in `.workers.dev`

> Deploy token troubleshooting: wrangler auto-detects your account via the token. If your token can access multiple accounts or lacks Account Settings Read, add `account_id = "..."` to `wrangler.toml`.

### 4. Custom domain

This repository deploys code only. No hostname binding is declared in `wrangler.toml` and no deploy step creates one, so the domain has exactly one owner — normally the infrastructure repo that manages the Cloudflare account:

```hcl
resource "cloudflare_workers_custom_domain" "ddns" {
  account_id = var.cloudflare_account_id
  hostname   = "ddns.example.com"
  service    = "ddns-worker"
  zone_name  = "example.com"
}
```

A Workers custom domain creates the proxied DNS record itself, so do not also manage a DNS record for the same hostname — the two would fight over the same record (the API marks it `read_only`). Binding the hostname in the dashboard (Workers → your Worker → Settings → Domains & Routes) works as well.

`wrangler deploy` leaves an existing custom domain untouched when the config lists no routes, so deploys never remove or rewrite it.

### 5. Rate limiting

The Worker enforces a built-in limit of **10 requests per minute per client IP** (via the Workers `[[ratelimits]]` binding in `wrangler.toml`). Requests over the limit get a `429` before any token or DNS work happens, which slows down token brute-force attempts. The limit is applied per Cloudflare location, so a globally distributed attacker could exceed it in aggregate — if you use a custom domain, you can additionally add a stricter Cloudflare Rate Limiting rule (Security → WAF → Rate limiting rules).

> The binding's `namespace_id` (`"1001"` in `wrangler.toml`) must be unique within your Cloudflare account. If another Worker on the same account uses the same ID, both share one quota — change it to any other integer in that case.

## Client usage

No dedicated client software is needed — a single `curl` call works. Use your deployed Worker URL. By default it looks like:

```
https://ddns-worker.<your-subdomain>.workers.dev/update
```

The request must be sent **from the network whose public IP you want in DNS** (e.g. the NAS itself, or any host behind the same NAT).

### Option 1: POST + Bearer token (recommended for scripts)

```bash
curl -fsS -X POST https://ddns-worker.<your-subdomain>.workers.dev/update \
  -H "Authorization: Bearer $DDNS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"nas.example.com"}'
```

Cron example (every minute, well within the Workers free tier):

```cron
* * * * * curl -fsS -X POST https://ddns-worker.<your-subdomain>.workers.dev/update -H "Authorization: Bearer $DDNS_TOKEN" -H "Content-Type: application/json" -d '{"name":"nas.example.com"}' >> /var/log/ddns.log 2>&1
```

### Option 2: GET + Basic Auth (recommended for routers / NAS)

For devices that only let you enter a single URL, embed the DDNS name and token in the URL using Basic Auth:

```bash
curl -fsS "https://nas.example.com:$DDNS_TOKEN@ddns-worker.<your-subdomain>.workers.dev/update"
```

Cron example:

```cron
* * * * * curl -fsS "https://nas.example.com:$DDNS_TOKEN@ddns-worker.<your-subdomain>.workers.dev/update" >> /var/log/ddns.log 2>&1
```

> **Warning**: this URL contains your token. Only configure it on trusted devices; do not paste it into browsers or chat apps.

### Response examples

```json
{ "status": "created",   "name": "nas.example.com", "type": "A", "ip": "203.0.113.10" }
{ "status": "updated",   "name": "nas.example.com", "type": "A", "ip": "203.0.113.10", "records_updated": 1 }
{ "status": "unchanged", "name": "nas.example.com", "type": "A", "ip": "203.0.113.10" }
```

Error responses: `400` bad request (e.g. malformed JSON body, missing `name` field, or non-string `name`), `401` bad or missing token (including malformed Basic auth payload), `403` name not whitelisted, `405` non-GET/POST, `429` rate limit exceeded, `502` upstream Cloudflare API failure (details are logged server-side).

## Security notes

- The client IP is taken from `CF-Connecting-IP`, which is set by the Cloudflare edge; clients cannot claim an arbitrary IP.
- Anyone holding `DDNS_TOKEN` can point a whitelisted name at *their own* IP. Keep the token secret and the whitelist as small as possible; this is inherent to DDNS.
- Deploy and DNS permissions are split: the deploy token can manage Workers but cannot touch DNS; the DNS token can update records only in the specific zones you selected during token creation.
- The DNS API token should be scoped to the smallest set of zones you actually use. It needs Zone:Read (to look up the zone ID) and DNS:Edit.
- Real credentials must never be committed; only the `.example` templates are tracked.

