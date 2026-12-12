# AGENTS.md

## This repository ships code only

The Worker's hostname binding and the DNS record it creates are owned by the
infrastructure repository, `SyuTingSong/infra` (see `cloudflare/workers.tf`
there, resource `cloudflare_workers_custom_domain`). To add, move or remove the
hostname, open a PR in that repository.

So, in this repository:

- Do not add `[[routes]]` / `custom_domain` to `worker/wrangler.toml`, and do
  not add a deploy step that appends one. Two writers for one binding means
  one of them gets overwritten.
- `wrangler deploy` is safe: with no routes in the config it never calls the
  routes or custom-domains APIs, so an existing custom domain survives every
  deploy.

## Tokens

- Deploy token (`CLOUDFLARE_API_TOKEN`): `Workers Scripts:Edit` plus
  `Account Settings:Read`. `account_id` is pinned in `wrangler.toml` because an
  Account API token cannot hold the user-scoped `User Details:Read` permission
  that account discovery needs. No zone permissions are needed here.
- Runtime DNS token (`CF_DNS_API_TOKEN`): `Zone:Read` + `Zone:DNS:Edit`,
  scoped to the zones in `ALLOWED_NAMES`.

## DDNS records are runtime state

Records the Worker maintains (`b1.host.xts.so`, `nas.xts.so` in the reference
deployment) are created and PATCHed by the Worker itself. They are deliberately
not managed in the infra repository, so never assume an IaC file matches the
current address.
