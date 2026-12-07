# Troubleshooting

Diagnostics for the most common failure modes when running an MCP server, broken down by symptom.

## Server won't start

### `Environment variable COSMOS_CHAIN_ID is not set`

The CLI couldn't load required configuration. Make sure your `.env` file is in the working directory the host launches the server from, or pass the variables through the host's `env` block (Claude Desktop's `claude_desktop_config.json` is the usual place).

### `At least one of COSMOS_RPC_URL or COSMOS_REST_URL must be set`

Pick one:
- `COSMOS_RPC_URL` + `COSMOS_GAS_PRICE` — full access (queries + transactions).
- `COSMOS_REST_URL` alone — query-only mode. `cosmos_tx`, `fund_credit`, `close_lease`, `deploy_app`, `convert_mfx_to_pwr`, etc. will raise `INVALID_CONFIG` at call time.

### `COSMOS_GAS_PRICE is required when COSMOS_RPC_URL is set`

Add `COSMOS_GAS_PRICE=0.01umfx` (or whatever the chain's minimum is) to your `.env`. The fee denom must be one the validators accept; check the chain config or use `cosmos_query bank denoms-metadata` once a query-only mode is up.

### `Invalid MANIFEST_FAUCET_URL: MANIFEST_FAUCET_URL must use HTTPS (got http://)…`

Same SSRF guard the chain RPC and REST URLs use. HTTPS required, except for `localhost` / `127.0.0.1` / `::1`. Either fix the URL or run a local faucet. The chain CLI wraps the validator's reason in an `Invalid MANIFEST_FAUCET_URL:` prefix before exiting.

### `MANIFEST_CONVERTER_ADDRESS environment variable is required`

Cosmwasm server only. Set it to the bech32 address of the MFX→PWR converter contract. Without it, the server refuses to start.

### `No wallet found. Either: 1. Run "manifest-mcp-chain keygen" … 2. Set COSMOS_MNEMONIC`

Wallet resolution order is keyfile (`MANIFEST_KEY_FILE`, default `~/.manifest/key.json`) → mnemonic env var (`COSMOS_MNEMONIC`) → fail. Generate or import a key via `npx -y -p @manifest-network/manifest-mcp-node manifest-mcp-chain keygen` / `import` (any of the five CLIs works — they all share the same keyfile). The bin name has to be selected out of the scoped package: `npx manifest-mcp-chain` would resolve `manifest-mcp-chain` as a *package* name, which does not exist on npm.

### `Failed to decrypt keyfile at <path>. Verify that MANIFEST_KEY_PASSWORD is correct.`

The password in `MANIFEST_KEY_PASSWORD` doesn't match the keyfile. The decrypt path checks before the server starts so an MCP host never silently gets a wallet-less process.

**If you are certain the password is right**, the keyfile may have been created by a release before ENG-668, whose hidden-input reader treated a whole stdin chunk as one keystroke. Pasting a password there appended the paste's trailing carriage return and/or newline to the secret, so the keyfile was encrypted with `yourpassword\r\n` while you believed it was `yourpassword`. The confirm prompt matched because the same paste was repeated. Try the exact bytes:

Pass the exact bytes **on the same line as the command**, so they reach the process. A bare `VAR=value` on its own line only sets a shell variable, which a subsequently launched CLI does not inherit:

```bash
# bash / zsh: $'...' is what makes \r and \n real bytes rather than literal backslashes
MANIFEST_KEY_PASSWORD=$'yourpassword\r\n' npx -y -p @manifest-network/manifest-mcp-node manifest-mcp-chain export

# if that fails, the paste may have carried only a newline
MANIFEST_KEY_PASSWORD=$'yourpassword\n' npx -y -p @manifest-network/manifest-mcp-node manifest-mcp-chain export
```

`export` takes `MANIFEST_KEY_PASSWORD` verbatim when it is set, and only prompts otherwise — deliberately, because the prompt treats CR and LF as submission and therefore *cannot* express the corrupted password. That is the one route into an affected keyfile.

Once it prints the recovery phrase, write it down, then `<cli> import` it under a password you type rather than paste. Current releases classify each character of a chunk individually, so a pasted password now produces exactly the same key as a typed one.

## Errors at tool call time

Most errors returned to the MCP client are JSON objects with a `code` field drawn from `ManifestMCPErrorCode`. (An error raised outside the Manifest error path — e.g. a `ProviderApiError` from a provider HTTP call — reaches the client without a `ManifestMCPErrorCode` and is logged as `UNKNOWN`.) The codes include these categories:

| Category | Codes | Meaning |
|----------|-------|---------|
| Configuration | `INVALID_CONFIG` | Missing/invalid env, query-only mode invoked for a tx, malformed input that's a static rule violation |
| Wallet | `WALLET_NOT_CONNECTED`, `WALLET_CONNECTION_FAILED`, `INVALID_MNEMONIC` | Wallet bootstrap failed or a wallet operation was attempted post-disconnect |
| Client / RPC | `RPC_CONNECTION_FAILED` | Couldn't reach the configured `rpcUrl` / `restUrl` |
| Query | `QUERY_FAILED`, `UNSUPPORTED_QUERY`, `INVALID_ADDRESS`, `INVALID_ARGUMENT`, `NOT_FOUND` | Failed read or query transport, unsupported subcommand, malformed bech32, a malformed argument (non-UUID id, bad FQDN), or an expected "no such entity" absence (`NOT_FOUND` — the chain answered no such entity; non-retryable, distinct from an HTTP/route 404 which stays `QUERY_FAILED`) |
| Transaction | `TX_FAILED`, `UNSUPPORTED_TX`, `SIMULATION_FAILED`, `GAS_LIMIT_EXCEEDED` | Transaction failure with a possibly unknown outcome, unsupported subcommand, simulation step failed, or a pre-broadcast safety abort (`GAS_LIMIT_EXCEEDED` — either `ceil(simulate × gasMultiplier)` or an explicit `fee.gas` exceeded the `COSMOS_MAX_GAS` / `maxGas` ceiling; non-retryable) |
| Module | `UNKNOWN_MODULE` | Module name not in the registry |
| User action | `OPERATION_CANCELLED` | A deliberate user decline / cancel / elicitation-timeout, or a completed user-selected orchestration recovery — neither a fault nor retryable; inspect operation-specific `details` because side effects may have completed |
| SKU resolution | `SKU_AMBIGUOUS` | A SKU `size`/`storage` name matched more than one active SKU; `details` carries `{ reason: 'AMBIGUOUS_SKU_NAME', size, candidates }` — disambiguate with `provider_uuid` / `sku_uuid` |
| Deploy | `DEPLOY_READINESS_UNCONFIRMED` | A paid lease exists, but the client cannot safely confirm it as ready. Either the readiness poll ended without a verdict, or the canonical final provider state was absent, malformed, or not ACTIVE. Carries `details.readiness_unconfirmed`, `lease_uuid`, and `partial`; orchestration final-state disagreement additionally carries `readiness_reason: 'final_state_mismatch'`, `state_source`, and bounded `observed_state`. Diagnose the existing lease instead of repeating `deploy_app` — see below |
| Restore | `RESTORE_NOT_RETAINED`, `RESTORE_REJECTED`, `RESTORE_ORPHAN_COMPENSATION_FAILED`, `RESTORE_COMMITTED_FAILURE`; compatibility-only `RESTORE_RETRYABLE` | Source not restorable (pre-flight, zero side effects), a locally known failure before the POST successfully compensated, unknown adoption / failed compensation, or a provider failure verdict after adoption. Current `restoreApp` does not emit `RESTORE_RETRYABLE`. Every restore POST exception, including all 4xx/5xx, network failures and malformed 2xx, preserves both lease IDs for reconciliation; do not cancel an uncertain target. `provider_status`, `provider_error_kind`, and `retry_after_ms` are diagnostic only: 429 with `Retry-After` does not authorize replay. All non-auto-retryable — restore is non-idempotent |
| Maintenance | `UPDATE_INDETERMINATE`, `RESTART_INDETERMINATE`, `MAINTENANCE_REQUEST_FAILED`, `MAINTENANCE_WAIT_FAILED` | A maintenance POST has an uncertain outcome or a readiness wait failed. Reconcile `app_status` / `app_releases`; never automatically replay the mutation. Default v0.13 mode has no command key or deduplication. Explicit PR240 mode carries `details.idempotency_key`: preserve it, the lease, operation, and exact payload. Intentional PR240 retries reuse the original key with fresh authentication; a new key starts another command. Exceptions are named by `details.provider_reason`, and their `next_step` replaces that advice: `410 maintenance_expired` needs a new key, `410 backend_storage_lost` admits no retry, and `429 maintenance_capacity_reserved` waits for your pending command on another lease (see [library usage](library-usage.md#restarting-and-updating-with-a-command-key)). In v0.13 mode, a `400` saying `Idempotency-Key` is required means the provider runs Fred PR #240 or later and the command did not run. Accepted-wait errors retain their original readiness/configuration diagnosis and command context. |

### `INVALID_CONFIG` from a transaction tool

Either the server was started in query-only mode (no `COSMOS_RPC_URL` / `COSMOS_GAS_PRICE`) or your input violated a static rule. The error `details.errors` array enumerates the issues.

### `RPC_CONNECTION_FAILED`

The configured endpoint isn't reachable. Verify the URL, that it's HTTPS-or-localhost, and that the chain is up. Transient connection errors are auto-retried with exponential backoff (3 retries, base 1s, max 10s); a sustained failure surfaces this code.

### `QUERY_FAILED` / `TX_FAILED`

The operation failed, but the code alone does not tell you whether the chain
rejected a transaction or whether submission occurred. `error.details` may carry
chain or transport diagnostics. Common causes:
- Insufficient balance.
- Sequence mismatch (rare; usually caused by another process broadcasting from the same wallet).
- A governance/billing rule that rejected the message.

If native CheckTx accepted a transaction and its inclusion wait or lookup then
failed, SDK-created clients preserve `details.sent: true` and the validated
`details.transactionHash`, with the original error in a non-enumerable cause
chain. `TX_FAILED` remains non-retryable; structured cancellation retains
`OPERATION_CANCELLED`. Inspect that hash and the current lease state before
another mutation. No transaction code, height or confirmation is inferred from
acceptance. A raw timeout or claimed `txId` without observed acceptance supplies
no submission evidence. Reconciled teardown outcomes retain these facts under
`reconciliation` or `details.reconciliation`, separately from successful receipts.

Caller cancellation remains prompt `OPERATION_CANCELLED` with the original
`details.reason`. On the supported native `signAndBroadcast`/broadcast path,
`details.transactionHash` retains the local hash only when this operation already
observed acceptance. Cancellation does not wait for acceptance, and late
observations do not update the error. `sent: true` remains conservative, so a
missing hash is not evidence that nothing was sent. Custom `signAndBroadcast` or
broadcast methods, SYNC-only calls and opaque compatibility callbacks gain no cancellation
hash. Deliberate cancellation bypasses `stopApp` terminal-state reconciliation.

### `SIMULATION_FAILED`

The transaction couldn't even be simulated (so it was never broadcast). Often an out-of-gas or message-validation failure. Try `cosmos_estimate_fee` with the same inputs to surface the chain's exact reason.

### `UNSUPPORTED_QUERY` / `UNSUPPORTED_TX`

The (module, subcommand) pair isn't in the registry. The error `details.availableSubcommands` lists what's valid for that module. Use `list_module_subcommands` to discover the surface for a given module.

### `UNSUPPORTED_QUERY` specifically from `cosmos.orm.*` or `liftedinit.manifest.*` in REST mode

The LCD adapter returns proxy objects for these two namespaces because manifestjs doesn't expose them over LCD. Switch to RPC mode (`COSMOS_RPC_URL`) for those queries.

### `INVALID_ADDRESS`

Bech32 prefix doesn't match `COSMOS_ADDRESS_PREFIX` (default `manifest`), or the address is malformed. Common when a tutorial uses `cosmos1…` against a chain configured for `manifest1…`.

## Deploy partial-success errors

**Completed orchestrated recovery.** A successful `retry_set_domain` returns the normal deployment result. A completed `salvage_without_domain`, `cancel_lease`, or `close_lease` choice instead terminates the original deploy flow with `OPERATION_CANCELLED`, `details.lease_uuid`, and the selected `details.recovery_outcome`; this shape intentionally does not set `details.partial`. Salvage retains the live, billing lease. Cancel/close choices also report what teardown actually did in `details.stop_outcome` (`stopped`, `cancelled`, or `already_inactive`) and `details.lease_state`. `details.transaction_hash` is present exactly when `stop_outcome` is `stopped` or `cancelled`, and absent for `already_inactive` (including post-broadcast terminal reconciliation). After a failed blocking attempt converges to terminal state, `details.reconciliation` retains the failed attempt's actual machine diagnostics separately; its explicit `sent: true` also sets outer `sent: true`. The retained original teardown error is non-enumerable for SDK inspection. A terminal pre-query has no reconciliation snapshot, and missing submission metadata means unknown. Do not retry the deployment automatically. A teardown failure that does not converge still rejects.

For unresolved failures, if `deploy_app` creates the lease but cannot complete normally, `details.partial` is `true` and `details.lease_uuid` normally identifies the existing paid lease. Some lower-level partial failures also include `provider_uuid` / `provider_url` and use a `Deploy partially succeeded:` message prefix, but callers should branch on structured details instead of prose. **Where confirmation stopped decides what to do — the cases below call for different responses.**

If Fred declares partial success but omits the lease UUID or supplies a malformed one, agent-core cannot target recovery safely. It throws `TX_FAILED` with `details.partial === true`, no `details.lease_uuid`, and a bounded `details.rejected_lease_uuid` when Fred supplied a value. No recovery callback or side effect runs. Preserve this error for operator investigation and do not redeploy automatically: the unidentified lease may still exist and be billing.

### `DEPLOY_READINESS_UNCONFIRMED` — readiness could not be safely confirmed

Every variant carries `details.readiness_unconfirmed === true`, `details.partial === true`, and `details.lease_uuid`. Do not repeat `deploy_app`: it is non-idempotent and the lease already exists. The related post-broadcast shapes are:

| Error shape | Meaning | Default response |
|-------------|---------|------------------|
| `DEPLOY_READINESS_UNCONFIRMED` + `readiness_unconfirmed` + either `failedStep: 'poll'` or `poll_reason` | Poll ended without a failure verdict | Inspect status; waiting may be appropriate |
| `DEPLOY_READINESS_UNCONFIRMED` + `readiness_reason: 'final_state_mismatch'` | Orchestration final-state disagreement | Inspect and report a persistent provider/client mismatch |
| Usually `QUERY_FAILED` + `failedStep: 'poll'` without `readiness_unconfirmed` | Poll returned failure, terminal, or uninterpretable state | Re-query chain and provider; close only a chain-ACTIVE, provider-confirmed failed lease |

Absence of `poll_reason` alone is not a discriminator.

#### The readiness poll ended without a verdict

This is the branch when `details.failedStep === 'poll'` or `details.poll_reason` is present. `poll_reason` is optional: typed deadline and provider-unreachable outcomes set it and may include `last_state` / `last_provision_status`; a first-read auth rejection, oversized status body, or token-mint failure can set only `failedStep: 'poll'`. In every case the lease exists, the manifest is uploaded, and **the provider never reported the deployment as failed**. A cold image pull alone can take 5 minutes, and the provider is allowed 10.

This is not a failed deploy, and closing the lease here can tear down a deployment that is working. In order:

1. `app_status({ lease_uuid })` — is it ACTIVE with running instances?
2. `app_diagnostics({ lease_uuid })` — the `provision_status` and failure attribution. `details.last_provision_status` on the error tells you what the poll last saw.
3. `wait_for_app_ready({ lease_uuid, timeout_seconds: 600 })` — keep waiting.
4. Only once the provider reports a **failed** `provision_status`, or you've decided to abandon the deploy: `close_lease({ lease_uuid })`.

Raise the deadline up front with `deploy_app({ …, timeout_seconds })` if your images are large.

#### The final provider state disagreed with readiness

For `DEPLOY_READINESS_UNCONFIRMED`, this branch has `details.readiness_reason === 'final_state_mismatch'`. The callback-oriented orchestration flow's readiness operation returned, but its canonical final state was absent, malformed, or a value other than `LEASE_STATE_ACTIVE`. `details.state_source` names the response field and bounded `details.observed_state` records what was seen; the client refuses to turn the disagreement into a successful ACTIVE result.

Inspect `app_status({ lease_uuid })` and `app_diagnostics({ lease_uuid })`. If the provider repeatedly omits or malforms the state, or reports a non-ACTIVE state after declaring readiness, capture the error message and provider response and report a provider/client compatibility issue. Do not blindly wait or redeploy; act on the verified lease state once the disagreement is understood.

### Readiness polling stopped on a provider state

`details.failedStep === 'poll'` with no `details.readiness_unconfirmed` is a different partial-success outcome, normally coded `QUERY_FAILED`. Re-query `app_status` and treat its on-chain `chainState` as authoritative:

- Chain ACTIVE with a recognized failed provider `provision_status`: inspect `app_diagnostics` / logs, then close the failed lease, even if the provider's lease-state field now says terminal.
- Chain CLOSED, REJECTED, or EXPIRED: the lease is already inactive; no cleanup transaction is needed.
- Chain ACTIVE while the provider reports CLOSED, REJECTED, or EXPIRED without a recognized failed `provision_status`: this is a source mismatch. The lease remains active and may still be billing; do not mistake the provider state for on-chain closure.
- An unexpected or unrecognized chain or provider state: preserve the lease, capture `app_status` / diagnostics, and report the mismatch.
- `app_status` throws, or returns `providerError` without `fredStatus`: the re-check itself is inconclusive. Preserve both the original partial-deploy error and the lease, then retry diagnosis later.

Do not close solely because `failedStep` is `poll`, and do not start another readiness wait after a confirmed failure. A diagnostic re-query must not replace the original partial-deploy error if it fails.

### Set-domain, manifest-upload, or pre-step callback failure

`details.failedStep` is `set_domain` or `upload`; a library callback that fails immediately after lease creation can omit `failedStep`. The manifest is not running on the lease and you're paying for it. Either retry the failing step when appropriate (providers can be transiently unhealthy), or close the orphaned lease with `close_lease({ lease_uuid })`. If that cleanup fails, report its error separately and retain the original partial-deploy error: its `lease_uuid`, provider context, and failed-step metadata remain the recovery record.

`details.billing_only === true` (with `failedStep: 'upload'`) means every SKU of the lease is billing-only at the provider (Fred PR #268; Fred v0.14 also sends `reason: billing_only`). The provider bills those SKUs and delivers their service outside Fred, so it refused the manifest and will never run an app on the lease. It acknowledges such a lease as soon as it sees it, so the lease is ACTIVE and billing, or soon will be. Do not retry the upload or redeploy with the same SKU. Close the lease unless you meant to buy that provider service, then deploy with a SKU the provider deploys; `details.next_step` says the same.

## App is stuck in `LEASE_STATE_PENDING`

Check the provider:

1. `app_diagnostics({ lease_uuid })` — `provision_status`, `fail_count`, `terminal_budget` when the provider reports it, and the failure attribution `reason` / `message` / `next_step`.
2. `get_logs({ lease_uuid, tail: 200 })` — container output (will be empty if the image hasn't pulled yet).
3. `app_status({ lease_uuid })` — chain state vs provider state may differ when something failed during provisioning.

Common causes:
- Image registry is allowlisted differently than you expected (the `allowed_registries` list isn't on-chain — it's provider config, only checked at upload time).
- Image is private and the provider doesn't have credentials.
- Tags don't exist (e.g. `myapp:lates` typo).
- The image fails admission on a provider running Fred PR #242 or later (surfaces as `ImagePullFailed`): its registry is not reachable over HTTPS, it exceeds the provider's image size budget (10 GiB by default), it has more than 128 layers, it has no manifest for the provider platform, or a layer has unsupported contents (sparse files, duplicate paths, dangling hardlinks). A registry rate limit or a stalled download fails the pull too; a later attempt can succeed.
- Resource limits in the SKU don't fit the container (rare; usually surfaces as a `ContainerExited` reason).

### Reading `reason`

`reason` is a stable, machine-readable failure category; `message` is a short human summary with no
host paths or raw command output. Both are omitted when no failure has been recorded. Providers
older than Fred v0.13.0 send a verbose `last_error` instead — the tools fall back to it and also
surface it on `message`, so either provider generation gives you a usable diagnosis.

| `reason` | Meaning | Who can act |
|---|---|---|
| `ContainerExited` | Container exited unexpectedly (crash, non-zero exit, OOM kill) | you |
| `HealthCheckFailed` | A health check never passed during startup (Fred PR #255). It never counts toward the provider closing the lease, so an ACTIVE lease is re-provisioned, and billed, until you fix the app or its `health_check` | you |
| `ContainerStartFailed` | The container runtime refused to start a container, which never ran: for example, its entrypoint is missing from the image (Fred PR #255). Like `HealthCheckFailed`, it never counts toward a close | you |
| `ImagePullFailed` | The image could not be pulled or failed admission — **after a failed update, the previous version can still be running** | you |
| `Internal` | Internal provider error, not your workload; often transient | you (retry once, then escalate) |
| `RestartFailed` | A restart you requested did not complete | you |
| `UpdateFailed` | An update failed and rolled back — **the app is still running the previous version** | you |
| `RestoreFailed` | A restore from retained data did not complete | you |
| `VolumeCleanupExhausted` | Volume cleanup failed after every retry | provider |
| `CleanupFailed` | Container/volume cleanup on deprovision failed | provider |
| `BackendStorageLost` | The provider irrecoverably lost the storage holding the lease (Fred PR #243); the app and its data on that provider are gone. The provider ends the lease on chain only in a later sweep, so it can still be ACTIVE and billing: check `app_status` `chainState` | nobody can recover this lease: deploy a new one and restore data from your own backups; you can `close_lease` a lease that is still ACTIVE yourself |
| `VolumeDeletePending` | A provision was refused while an earlier deletion of the lease's own volume finishes (Fred PR #250); transient. Fred v0.14 only: later Fred never refuses a provision for a pending deletion | provider |
| `VolumeDeletionInProgress` | The lease is closing and its volume is still being deleted (Fred PR #250); progress, not a failure. Fred v0.14 only: on later Fred a close never waits for a deletion | provider |
| `Unknown` | Marked failed with no specific cause recorded | you |

Keep in mind:

- **The set is open and add-only.** A provider running a newer Fred may return a `reason` not listed
  here. That is expected, not an error: treat it as a generic failure and read `message`. The tools
  pass unknown values through untouched and simply omit `next_step`.
- **What decides a close depends on the provider.** On a provider running Fred PR #252 or later,
  `terminal_budget` decides: `verdict: exhausted` means the provider will close the lease for
  repeated failures of the workload itself (at least three in a row over at least 30 minutes),
  `retry` means it re-provisions, and `fail_count` is only a lifetime count. Without
  `terminal_budget`, do not assume the lease is safe: a Fred v0.13 provider closes a failed ACTIVE
  lease once `fail_count` reaches its reprovision limit (3 by default).
- **A non-empty `reason` does not mean the app is down.** Fred keeps the attribution on a healthy
  lease whose last update rolled back, so a `ready` app can legitimately report
  `reason: UpdateFailed` or `ImagePullFailed`. Decide liveness from `provision_status`, not from the
  presence of `reason`.
- **A lost backend is final.** For a `BackendStorageLost` lease, `app_status` reports the reason.
  `app_diagnostics` reports the provider's `410 backend_storage_lost` with a `next_step`, and a
  `restore_app` naming the lease as the source refuses it as `RESTORE_NOT_RETAINED` before
  creating anything. The provider's reconciler ends the lease on chain only in a later sweep, and
  an untrusted report of the lease or pending inventory recovery can defer that, so read
  `chainState` instead of assuming the lease has ended. While it is still ACTIVE it may still be
  billing (you can close it yourself with `close_lease`), and the provider answers `get_logs`,
  `app_releases`, `restart_app`, and `update_app` with the same `410`: the maintenance tools report
  it with a `next_step`, and `get_logs` and `app_releases` return the provider's body. Once the
  lease has ended, those tools refuse it as inactive. Fred gives these answers only until the
  lease has ended and a later sweep prunes its placement record; it then answers like any other
  ended lease and no longer reports the cause.

## Auth token rejected by the provider

The provider enforces a 30-second max token age and 10-second max-future skew. If your machine clock drifts (especially in containers with a stale clock at startup), token construction will succeed but the provider will reject. Sync NTP. Replay attacks within the 30-second window are rejected by signature deduplication; the `AuthTimestampTracker` makes sure two consecutive calls don't share a timestamp.

## `SSRF blocked: … resolves to … which is in blocked range 'loopback'`

The provider/Fred fetch guard (`MANIFEST_FRED_FETCH_GUARDED`, on by default) resolves the target host at connect time and blocks any non-`unicast` IP. A provider or lease URL that passes the HTTPS-or-localhost scheme check but points at `localhost` / `127.0.0.1` / `::1` — common in local development against a provider on your own machine — is allowed by the URL validator but then **blocked at connect time** by the guard, surfacing as `SSRF blocked: <host> resolves to <ip> which is in blocked range 'loopback' (…)`.

To reach a localhost provider in development, disable the guard: `MANIFEST_FRED_FETCH_GUARDED=0` (fred) or `MANIFEST_AGENT_FETCH_GUARDED=0` (agent). Only do this in trusted local setups — the guard is what stops a malicious on-chain provider URL from reaching your internal network.

## "Tool returned a structured response that doesn't match its outputSchema"

This came up during the v0.7.0 rollout — `app_diagnostics` declared `last_error` as required when the provider can omit it. If you see something similar now, file an issue with the tool name and the response payload; the schemas are pinned by tests and shouldn't drift silently.

Note that `last_error` is now a deprecated alias kept only for providers older than Fred v0.13.0; the current failure fields are `reason` and `message` (see [Reading `reason`](#reading-reason) above).

## Logs aren't showing up

`LOG_LEVEL` defaults to `warn`. Set `LOG_LEVEL=debug` (or `info`) in your environment to see the per-request lines. **All output goes to stderr** — stdout is reserved for the MCP JSON-RPC protocol. In Claude Desktop, server stderr appears in `~/Library/Logs/Claude/mcp-server-<name>.log` (macOS) or the equivalent path on your platform.

## E2E suite fails locally

The E2E environment requires Linux, systemd, local Docker, initialized submodules, and a dedicated XFS project-quota mount at `/mnt/fred-xfs`. Fred's stateful backend runs natively on the host. Follow [E2E environment setup](e2e-setup.md), including verification and coherent resets. Then run:

```bash
git submodule update --init --recursive
npm ci
npm run build
npm run check:e2e-env
docker compose -f e2e/docker-compose.yml build
bash e2e/scripts/devnet.sh up
npm run test:e2e
# Preserve the authority journals and XFS identity together for the next startup.
bash e2e/scripts/devnet.sh down
# For a complete disposable reset, follow docs/e2e-setup.md.
```

Collect container and native backend logs with `bash e2e/scripts/devnet.sh logs`. If the chain container fails to boot, inspect its entries first. The chain image is built from `submodules/manifest-ledger` at the pinned commit; if that submodule is dirty or behind, the chain won't have the right protobuf surface for manifestjs.

## Still stuck

Open an issue at <https://github.com/manifest-network/manifest-mcp-mono/issues> with the error code, the redacted error JSON, and `LOG_LEVEL=debug` server output. Do not paste raw mnemonics, keyfile contents, or `MANIFEST_KEY_PASSWORD`.
