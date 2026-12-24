# Wrangler OIDC session

A GitHub Action for deploy jobs that reach the Cloudflare API through a broker instead of holding a Cloudflare API
token. It exchanges the run's GitHub OIDC token for a short-lived broker session and points Wrangler at the broker. When
the job ends, its post step revokes the session, whether the job succeeded or not.

The broker decides what the session may do; this action only opens and closes it. Nothing in the repository that uses
it holds a Cloudflare credential.

## Use

```yaml
permissions:
  id-token: write
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@<full commit sha>
        with:
          persist-credentials: false
      # Install the project's dependencies, Wrangler among them.
      - run: npm ci
      - uses: contember/wrangler-oidc-session@<full commit sha> # v1.0.0
        with:
          broker-url: https://broker.example.com
          application: site@production
          account-id: 0123456789abcdef0123456789abcdef
          # working-directory: .   # where node_modules/wrangler is
      - run: npx wrangler deploy
```

| Input | Required | Meaning |
|---|---|---|
| `broker-url` | yes | The broker's origin: `https:`, no path, query, fragment or credentials. It is also the audience of the OIDC token. No default. |
| `application` | yes | The application the broker knows, as `<app>@<env>`. |
| `account-id` | yes | The Cloudflare account id, 32 lowercase hex characters. |
| `working-directory` | no | Where Wrangler is installed, default `.`. Run `wrangler` from the same directory. |

- `id-token: write` lets the job ask GitHub for an OIDC token. Without it the action fails and says so.
- Pin the action to a full commit SHA, as every third-party action. Each release has a tag (`v1.0.0`); the SHA it
  points at is what a workflow pins.
- The session lives 10 minutes, so put the action right before the Wrangler steps.

The action exports to the job's later steps `CLOUDFLARE_API_TOKEN` (the broker session, not a Cloudflare token),
`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_BASE_URL` (`<broker-url>/cf/client/v4`). It sets no output.

## What it does with credentials

- **The OIDC token.** Requested from the endpoint the runner names (`ACTIONS_ID_TOKEN_REQUEST_URL`), with the broker's
  origin as the audience, and sent only to `<broker-url>/v1/assume-role`. Each attempt asks for a fresh token. The
  runner's request token is masked before the first request, each OIDC token before it is sent.
- **The session.** Masked as soon as it arrives, then saved in the step's state (`GITHUB_STATE`, for the post step)
  and exported as `CLOUDFLARE_API_TOKEN` (`GITHUB_ENV`), so every later step of the same job can use it until it
  expires or is revoked. The post step sends it once, to `<broker-url>/v1/revoke`.
- **No redirects.** Every request that carries a credential is sent with `redirect: 'manual'`; a 3xx is a failure,
  never followed. Each request times out after 15 s and reads at most 16 KiB of the answer.
- **What is printed.** Fixed messages, the HTTP status, and the error `type` only when it is one of the broker's known
  types. Nothing else from an answer body is printed, and an unexpected exception prints a fixed message, not its own.
- It never runs Wrangler: it reads the installed Wrangler's `package.json` and fails below the oldest version the
  broker serves (4.176.0). Above the newest minor the broker's call table is recorded against, it warns.

When the broker answers 503 `unavailable` (it could not load the key set of GitHub's OIDC issuer), the action waits
45 s, then 90 s, and tries again each time with a fresh OIDC token: three attempts in about 2.5 minutes. Every other
refusal fails the step at once.

## The broker's protocol

| Call | Request | Answer |
|---|---|---|
| Open a session | `POST /v1/assume-role`, JSON `{ token, application }`, where `token` is the OIDC token | `200 { token, expiresAt }`; a refusal `{ error: { type } }` |
| Revoke it | `POST /v1/revoke`, `Authorization: Bearer <session>` | `200 { revoked: true }` |
| Cloudflare API | `<broker-url>/cf/client/v4/…`, as Wrangler calls the API | as the Cloudflare API |

## Develop

`dist/` is committed, because GitHub runs an action from the repository without installing it. Build it with the Bun
version in `.bun-version`: another Bun version bundles differently, and `check-dist` fails in CI.

```bash
bun install
bun test              # against a broker stub on 127.0.0.1
bunx tsc --noEmit
bun run build         # rebuilds dist/; commit it with the source
bun run check-dist    # fails when dist/ is not the build of the source
```

## Licence

MIT, see [LICENSE](./LICENSE).
