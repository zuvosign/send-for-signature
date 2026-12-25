# ZuvoSign send for signature

Send a PDF from a GitHub workflow for e-signature with [ZuvoSign](https://zuvosign.com). The action can wait until
everyone has signed, then keeps the signed copy as an artifact of the run.

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  with:
    persist-credentials: false
- id: zuvosign
  uses: zuvosign/send-for-signature@v1
  with:
    api-key: ${{ secrets.ZUVOSIGN_API_KEY }}
    files: contracts/offer-letter.pdf
    signers: |
      Lena Ortiz <lena.ortiz@example.com>
    wait: true
```

A full workflow is in [examples/send-for-signature.yml](examples/send-for-signature.yml).

## Before you start

1. Make a ZuvoSign account and an API key in Developers, API keys, with the read, files, write and send permissions. Start with a test key (`zs_test_`): test mode
   sends no mail to real people, and an address with `+sign` before the `@` (for example
   `lena.ortiz+sign@example.com`) signs by itself a moment later, so you can try the whole flow.
2. In your repository, open Settings, Secrets and variables, Actions, and add the key as `ZUVOSIGN_API_KEY`.
3. Check out your repository before this step, so the action can read the file.

The runner needs Node.js 18 or later. Every GitHub hosted runner has it.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `api-key` | yes | | Your API key, from a secret. |
| `files` | yes | | The PDF to send, as a path in your workspace. Several files go one per line (at most 10, 50 MB each). |
| `signers` | yes | | One person per line, as `Name <name@example.com>`. At most 12 with `placement: last-page` (10 on a US Letter page). Lines that start with `#` are skipped. |
| `title` | no | the first file's name | The title people see in their invitation (at most 150 characters). |
| `message` | no | | A short message in the invitation (at most 2000 characters). |
| `placement` | no | `last-page` | `last-page` puts one signature box and the date for each signer at the bottom of the last page of the first file. `form-fields` gives the PDF's own form fields to the one signer. |
| `sequential` | no | `false` | `true` sends to one signer after another, in the order of the lines. |
| `expires-in-days` | no | `0` | Days until the request expires (1 to 365). `0` uses your account's default. |
| `external-id` | no | | Your own reference, to find the request later through the API. |
| `wait` | no | `false` | `true` waits until everyone has signed, then downloads the signed copy. |
| `timeout-minutes` | no | `60` | How long to wait (1 to 360). Keep it under your job's own time limit. |
| `poll-seconds` | no | `30` | How often to check while waiting (10 to 600). |
| `fail-on-timeout` | no | `true` | `true` fails the step when the wait ends first. `false` only warns. The request stays open either way. |
| `download` | no | `signed` | What to keep once the request is completed: `signed` (a zip when there are several files), `zip`, `audit_trail` or `none`. |
| `upload-artifact` | no | `true` | `true` uploads the downloaded file as a workflow artifact. |
| `artifact-name` | no | `zuvosign-signed` | The artifact's name. |
| `artifact-retention-days` | no | `0` | Days the artifact is kept (1 to 90). `0` uses your repository's setting. |
| `live` | no | `false` | Must be `true` to use a live key, so a copied workflow never emails real people by mistake. |
| `base-url` | no | `https://api.zuvosign.com` | The API address. Change it only for a local test server. |

## Outputs

| Output | What it holds |
|---|---|
| `envelope-id` | The id of the signature request (`env_...`). |
| `status` | `sent`, `completed`, `declined`, `voided` or `expired` when the step ended. |
| `mode` | `test` or `live`. |
| `signed-file` | The path of the downloaded file on the runner, empty when nothing was downloaded. |
| `sha256` | The SHA-256 of the downloaded file. |
| `artifact-id` | The id of the uploaded artifact. |

## What happens

1. The files go up with the people in one request (a draft).
2. The fields are placed, then the request is sent. If either step fails, the draft is deleted, so nothing half made
   is left behind.
3. With `wait: true` the action checks the status every `poll-seconds`. A declined, revoked or expired request fails
   the step.
4. When the request is completed, the signed copy is downloaded and uploaded as an artifact.

Writes carry an idempotency key made from the run, so a network retry never sends the same request twice. Errors
start with the HTTP status, for example `[400] A field is outside the page. (fields)`, and give the request id to
quote if you contact us.

Waiting uses runner minutes. For requests that take days, send without `wait`, then use a webhook or a later
workflow with the `envelope-id` to fetch the signed copy.

## Legal level

Documents signed this way carry a simple electronic signature with an audit trail. Read
[zuvosign.com/legal/validity](https://zuvosign.com/legal/validity) for what that means where you are.

## Help

Developer docs: [zuvosign.com/developers/docs](https://zuvosign.com/developers/docs). Questions:
[zuvosign.com/contact](https://zuvosign.com/contact). Security reports: see [SECURITY.md](SECURITY.md).

MIT licence.
