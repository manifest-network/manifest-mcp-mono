# SDK cookbook

[`@manifest-network/manifest-sdk`](../packages/sdk/README.md) is the supported way to build a TypeScript app on Manifest + Fred without speaking the MCP protocol. It aggregates `core` + `fred` + `agent-core` behind one typed surface, so an app composes **only** the SDK and [`manifestjs`](https://www.npmjs.com/package/@manifest-network/manifestjs). The reference consumer is **Barney**, the Manifest web frontend.

This is the deep dive. For a 60-second start, see the [SDK README](../packages/sdk/README.md).

```bash
npm install @manifest-network/manifest-sdk @manifest-network/manifestjs
```

> **Browser compatibility.** The SDK barrel and its universal subpaths are browser-bundleable without unguarded Node-only modules. CosmJS retains a guarded optional `crypto` fallback but uses Web Crypto in browsers. `/node` is mapped to fail fast under browser resolution because it owns the SSRF-guarded transports. `/orchestration` is universal, but its opt-in filesystem operations — `deployApp(spec, callbacks, { dataDir })` manifest persistence and `loadChainDenomMap(path)` — require Node when called. Use a `cosmos-kit` / Keplr / Leap wallet with the universal client and capability subpaths for browser apps.

## Choosing a client

Three factories, all returning a bound client whose methods close over the ports for you. Pick by what you need to do:

| Factory | Needs a wallet? | Gives you |
|---------|-----------------|-----------|
| `createManifestReadClient` | No | Chain **reads** only (`getBalance`, `getLease`, `getSKUs`, …) |
| `createManifestClient` | Yes | Reads **+ on-chain transactions** (`fundCredits`, `setItemCustomDomain`, `stopApp`, `executeTx`) |
| `createFredClient` | Yes | Everything above **+ the Fred provider lifecycle** (`deployApp`, `appStatus`, `getAppLogs`, `restartApp`, `updateApp`, `waitForLeaseStatus`, …) |

All three share the same options (`{ config, fetch?, chainIdentityFetch?, logger? }` — plus a required `walletProvider` for the two signing factories, and a few not-yet-active `@beta` fields) and the same lifecycle rule: **`dispose()` every client** when you're done. Each client retains its wallet and a frozen configuration snapshot. Compatible holders with the same wallet reference, configuration values, and chain-identity fetch reference share cached transports until the last holder disposes. Different wallets, gas policies, and read clients can safely use the same endpoints. Broadcast locks and pending sequences remain shared by chain ID and account across these independent clients, including clients using different RPC endpoints.

Query clients verify the selected endpoint against `config.chainId` before exposing queries. When `restUrl` is configured, REST remains preferred and verification reads `/cosmos/base/tendermint/v1beta1/node_info`. Otherwise, each RPC query initialization attempt first sends a JSON-RPC `status` POST to the exact configured `rpcUrl`, preserving its path and query string. It validates the JSON-RPC envelope, matching response ID, and `result.node_info.network`. Retries and replacement query clients repeat verification; reuse of an already cached query client does not. Signing clients also verify the RPC chain ID before returning each new signing connection, so configured REST and RPC endpoints must agree before signing. Unavailable or malformed identity responses fail closed.

REST and RPC query identity requests use `chainIdentityFetch` (the captured platform fetch by default). Each rejects redirects, caps the response at 64 KiB and supplies a 10-second abort signal; injected transports must honor that signal to enforce the deadline. The REST request preserves a configured path prefix. Configure the canonical RPC URL, including any trailing slash required by the gateway: the identity preflight rejects redirects even though CosmJS's normal transport follows them. This option configures only identity verification; generated LCD queries continue to use Axios and RPC connections use CosmJS. Provider HTTP uses the separate `fetch` option, so a trusted localhost/private chain endpoint does not require relaxing provider SSRF protection. The generated RPC factories do not expose their underlying Comet clients, so the query check is a separate preflight request. It detects endpoint mistakes; it cannot establish that a dishonest endpoint, or a load balancer routing later requests to a different chain, will keep serving the verified network.

RPC success envelopes must omit `error`, as required by [JSON-RPC 2.0](https://www.jsonrpc.org/specification#response_object); even `error: null` is rejected. The fixed request ID checks request/response correspondence and provides no freshness or authentication guarantee. Connection initialization, including the status preflight, is outside the `rateLimit.requestsPerSecond` token bucket; retries remain bounded by `config.retry`. Reuse clients to avoid repeated initialization traffic.

```ts
import { createConfig, createManifestReadClient } from '@manifest-network/manifest-sdk';

const config = createConfig({
  chainId: 'manifest-1',
  rpcUrl: 'https://rpc.manifest.example/',
  gasPrice: '0.01umfx', // required when rpcUrl is set
  // A read-only client can instead take a query-only config — `restUrl` alone, no
  // rpcUrl/gasPrice — which keys separately from any signing client on the same chain.
});

const read = await createManifestReadClient({ config });
const balance = await read.getBalance('manifest1abc…');
read.dispose();
```

## Wallets — the `WalletProvider` port

Signing happens at the edge: you pass a `WalletProvider`, and the SDK never sees key material. The interface is small — `getAddress`, `getSigner`, and (for provider auth) an optional `signArbitrary`.

**Node** — use the bundled `MnemonicWalletProvider` (two-arg: config, then mnemonic):

```ts
import { MnemonicWalletProvider } from '@manifest-network/manifest-sdk';

const walletProvider = new MnemonicWalletProvider(config, process.env.MANIFEST_MNEMONIC!);
```

**Browser** — wrap your wallet adapter's offline signer. `cosmos-kit` exposes `signArbitrary` as a *separate* hook value (not a method on the signer), so thread it in directly:

```ts
import type { WalletProvider } from '@manifest-network/manifest-sdk';
import { useChain } from '@cosmos-kit/react';

const { address, getOfflineSigner, signArbitrary } = useChain('manifest');

const walletProvider: WalletProvider = {
  getAddress: async () => address,
  getSigner: async () => getOfflineSigner(),
  signArbitrary, // ADR-036 — required for the Fred provider lifecycle
};
```

`signArbitrary` is optional on the interface because not every flow needs it: chain reads and transactions don't, but the Fred provider endpoints (`deployApp`, `appStatus`, …) authenticate with ADR-036 tokens minted from it.

## Reads

Every read is a bound method on all three clients. Branded ids the SDK returns are already typed; you only `parse*` ids that arrive from outside.

```ts
import { LeaseState } from '@manifest-network/manifest-sdk/deploy';

const balance = await client.getBalance(address);
const skus = await client.getSKUs({});
const leases = await client.getLeasesByTenant({ tenant: address, stateFilter: LeaseState.LEASE_STATE_ACTIVE });
const lease = await client.getLease(leaseUuid); // leaseUuid: string | LeaseUuid
```

The full set — `getBalance`, `getLease`, `getLeasesByTenant`, `getSKUs`, `getProviders`, `getLeaseByCustomDomain`, `getBillingParams`, `getWithdrawableAmount` — is also exported as free `fn(ctx, input)` functions from `@manifest-network/manifest-sdk/reads` for when you want to tree-shake a single read without the client. (`resolveSku` / `listSkuCandidates` are bound on the client too, but as free fns they live on `/catalog` — see *Catalog and SKU resolution* below.)

> **`getWithdrawableAmount` is deprecated.** manifest-ledger v2.5.0 settles billing per stream, one stream per provider, tenant and denom, so a lease has no withdrawable amount of its own. Against such a chain the read rejects with `UNSUPPORTED_QUERY`; it still answers on a chain up to v2.4.0. Read the provider's total through `client.query.liftedinit.billing.v1.providerWithdrawable({ providerUuid, pagination })`, which answers on both: each response is one page, so sum `amounts` until `pagination.nextKey` is empty. The read will be removed in a later breaking release.

## Transactions

The on-chain tx methods live on the signing clients. `parse*` untrusted input at the boundary:

```ts
import { parseFqdn } from '@manifest-network/manifest-sdk';

await client.fundCredits({ amount: '5000000upwr' });

await client.setItemCustomDomain({
  leaseUuid,                          // already branded (from deployApp) — no cast
  customDomain: parseFqdn(userInput), // throws INVALID_ARGUMENT on a bad FQDN
  serviceName: 'web',                 // omit for single-service leases; pass { clear: true } to release
});

await client.stopApp({ leaseUuid });
```

### Batching: `executeTx`

`executeTx` puts multiple messages in **one atomic transaction** (all-or-nothing), and serializes broadcasts per signer so sequences can't nonce-clash. Messages are standard `EncodeObject`s built from `manifestjs` codecs:

```ts
import type { EncodeObject } from '@manifest-network/manifest-sdk/deploy';
import { MsgFundCredit } from '@manifest-network/manifestjs/dist/codegen/liftedinit/billing/v1/tx.js';

const fund = (amount: string): EncodeObject => ({
  typeUrl: '/liftedinit.billing.v1.MsgFundCredit',
  value: MsgFundCredit.fromPartial({ sender: address, tenant: address, amount: { denom: 'upwr', amount } }),
});

await client.executeTx([fund('1000'), fund('2000')]); // one tx, two messages
```

## Deploying an app

`client.deployApp` is the canonical path — one call creates the lease, uploads the manifest, and waits until the provider reports ready. Pass `image` + `port` for a single service, or `services` for a stack (never both):

```ts
// Single service
const { lease_uuid, provider_url, state } = await client.deployApp({
  image: 'nginxinc/nginx-unprivileged:alpine',
  port: 8080,
  size: 'docker-micro',          // an SKU tier — discover via client.getSKUs({})
  env: { LOG_LEVEL: 'info' },     // optional
  customDomain: 'app.example.com', // optional — claims the FQDN on the new lease
});

// Multi-service stack
await client.deployApp({
  services: {
    web: { image: 'nginxinc/nginx-unprivileged:alpine', ports: { '8080/tcp': {} } },
    db: { image: 'postgres:16', ports: { '5432/tcp': {} }, env: { POSTGRES_PASSWORD: '…' } },
  },
  size: 'docker-micro',
  customDomain: 'app.example.com',
  serviceName: 'web', // which service the domain points at (required for stacks)
});
```

Stack port keys always include the protocol. `host_port` must be omitted (or
`0`) because Fred assigns it dynamically; `ingress: true` selects at most one
TCP port for public routing. `PortConfig` is available from every scoped SDK
subpath that exposes a service input:

```ts
import type {
  PortConfig,
  ServiceConfig,
} from '@manifest-network/manifest-sdk/orchestration';

const publicHttp: PortConfig = { ingress: true };
const web: ServiceConfig = {
  image: 'nginxinc/nginx-unprivileged:alpine',
  ports: { '8080/tcp': publicHttp },
};
```

The result carries the branded `lease_uuid`, the `provider_uuid` / `provider_url`, the `state`, and (best-effort) `connection` info.

**Partial-success errors.** This subsection describes the bound `client.deployApp` path (and the equivalent free function from `/deploy`). Most failures after the create-lease tx are wrapped in a `ManifestMCPError` whose message is prefixed `Deploy partially succeeded:` and whose `details.lease_uuid` names the lease. The outcomes below require different responses.

The defensive exception is a malformed Fred envelope: if Fred declares partial success but omits the lease UUID or supplies an invalid one, agent-core throws `TX_FAILED` with `details.partial === true`, no usable `details.lease_uuid`, and a bounded `details.rejected_lease_uuid` when a value was supplied. It does not invoke recovery callbacks or side effects. Preserve and escalate that error rather than redeploying automatically because an unidentified paid lease may exist. The sample below naturally falls through to its final `throw` for this shape.

One opt-in exception is not wrapped: if a caller supplies `pollOptions.checkChainState` and it reports a terminal on-chain state, `deployApp` rethrows `TerminalChainStateError` (a `ProviderApiError`) with `details.lease_uuid` and no partial-success prefix. The chain has already made that lease inactive, so surface the error rather than trying to close the lease again. The recovery sample below intentionally lets this error fall through to its final `throw`.

- **`details.readiness_unconfirmed === true`** — the lease exists, the manifest is uploaded, and the provider never reported a failure. The poll ended without a verdict because of a deadline, an unreachable or rejecting status endpoint, an invalid/oversized response, an authentication failure, cancellation, or another non-verdict error. The app may be starting right now. **Do not close it**: for `DEPLOY_READINESS_UNCONFIRMED`, re-check with `client.appStatus` or wait longer with `waitForAppReady({ timeoutMs })`; for `OPERATION_CANCELLED`, respect the cancellation and retain the lease UUID for later diagnosis. `details.failedStep` is `poll`; `poll_reason` is present only for the typed deadline / provider-unreachable variants.
- **`details.failedStep === 'poll'` without `readiness_unconfirmed`** — polling returned `PROVISION_FAILED`, a terminal provider state, or a state this client cannot interpret. Re-query status before acting and treat `chainState` as authoritative: close when the chain still says ACTIVE and the provider returns a recognized failed `provision_status`; a terminal **on-chain** state is already inactive. A provider terminal state while the chain is ACTIVE is not proof that billing stopped. If its `provision_status` does not confirm failure, preserve and report the mismatch. If the re-query throws, or returns `providerError` without `fredStatus`, preserve the original deploy error and lease for later diagnosis. Never close solely because `failedStep` is `poll`.
- **Set-domain, upload, or pre-step callback failure** — the manifest never reached a running state, so closing the lease is the cleanup if you do not retry the failed step. With `details.billing_only === true` there is nothing to retry: every SKU of the lease is billing-only at the provider (Fred PR #268), which bills it without ever deploying a manifest, so close it unless the tenant meant to buy that service. Treat cleanup as best-effort: if it fails, report that failure separately but preserve the original partial-deploy error and its recovery metadata.

The explicit second `waitForAppReady` below has different error precedence from those best-effort diagnostics and cleanup calls. A failure from this new operation intentionally propagates, but it can fail during its chain/provider pre-flight before observing readiness; those pre-flight errors can carry less recovery context than the original partial-deploy error. Record the already-known lease UUID immediately before the call, as the sample does. If the wait succeeds, the final `throw err` still preserves the original partial-deploy error because the initial `deployApp` call did not return its full success value.

```ts
import {
  asLeaseUuid,
  ManifestMCPError,
  ManifestMCPErrorCode,
  sanitizeForLogging,
} from '@manifest-network/manifest-sdk';
import {
  LeaseState,
  PROVISION_FAILED,
  waitForAppReady,
} from '@manifest-network/manifest-sdk/deploy';

try {
  await client.deployApp(spec);
} catch (err) {
  if (err instanceof ManifestMCPError && typeof err.details?.lease_uuid === 'string') {
    // the id came from the SDK's own error → trusted, so `as*` (not `parse*`)
    const leaseUuid = asLeaseUuid(err.details.lease_uuid);
    if (typeof err.details.recovery_outcome === 'string') {
      // Defensive if this handler is reused around orchestration: the chosen
      // recovery already completed. Salvage deliberately keeps the billing
      // lease; cancel/close already ran stopApp. Never feed either case into
      // generic cleanup or deploy again automatically.
      console.info(
        'Orchestrated deploy recovery completed; skipping cleanup:',
        err.details.recovery_outcome,
      );
    } else if (err.details.readiness_unconfirmed === true) {
      // Bound Fred path: polling ended without a failure verdict.
      if (err.code !== ManifestMCPErrorCode.OPERATION_CANCELLED) {
        // This explicit attempt can fail during chain/provider pre-flight before
        // it polls. Record the trusted UUID because those errors can omit details;
        // any failure from the new operation intentionally propagates
        // instead of `err`.
        console.info(
          'Starting explicit readiness retry for existing partial-deploy lease:',
          leaseUuid,
        );
        await waitForAppReady(client, { address, leaseUuid }, { timeoutMs: 600_000 });
      }
    } else if (err.details.failedStep === 'poll') {
      // Re-check both sources. A provider-terminal state does not make the chain inactive.
      const current = await client
        .appStatus({ address, leaseUuid })
        .catch((statusErr: unknown) => {
          console.warn(
            'Could not re-check partial deploy status; preserving the original deploy error:',
            sanitizeForLogging(
              statusErr instanceof Error ? statusErr.message : String(statusErr),
            ),
          );
          return undefined;
        });
      if (current !== undefined) {
        const chainState = current.chainState.state;
        const chainActive = chainState === LeaseState.LEASE_STATE_ACTIVE;
        const chainTerminal =
          chainState === LeaseState.LEASE_STATE_CLOSED ||
          chainState === LeaseState.LEASE_STATE_REJECTED ||
          chainState === LeaseState.LEASE_STATE_EXPIRED;
        const provisionStatus = current.fredStatus?.provision_status;
        const providerReportsFailure =
          provisionStatus !== undefined && PROVISION_FAILED.has(provisionStatus);

        if (!chainTerminal) {
          if (current.providerError !== undefined || current.fredStatus === undefined) {
            // The chain may still be ACTIVE, but provider status could not be confirmed.
            console.warn(
              'Provider status re-check was inconclusive; preserving the lease:',
              sanitizeForLogging(current.providerError ?? 'provider status was absent'),
            );
          } else if (chainActive && providerReportsFailure) {
            await client.stopApp({ leaseUuid }).catch((cleanupErr: unknown) => {
              console.warn(
                'Failed to close the confirmed failed lease; preserving the original deploy error:',
                sanitizeForLogging(
                  cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
                ),
              );
            });
          } else {
            // Provider/chain mismatch or an unrecognized state: preserve and investigate.
            console.warn(
              'Lease status is not safe to clean up automatically; preserving the lease.',
            );
          }
        }
        // Only CLOSED/REJECTED/EXPIRED on chain proves no cleanup tx is needed.
      }
    } else {
      // Setup failed before polling reached a running app.
      await client.stopApp({ leaseUuid }).catch((cleanupErr: unknown) => {
        console.warn(
          'Failed to clean up the partially configured lease; preserving the original deploy error:',
          sanitizeForLogging(
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          ),
        );
      });
    }
  }
  throw err;
}
```

> **Readiness deadlines.** `pollLeaseUntilReady` defaults to `DEFAULT_POLL_TIMEOUT_MS` (10 minutes) — what the provider is actually allowed to take, including a 5-minute cold image pull. Override per call with `pollOptions.timeoutMs` (`deployApp`) or `timeoutMs` (`waitForAppReady`). Reaching the deadline throws `LeaseReadinessUnconfirmedError` (a `ProviderApiError` subclass, `reason: 'deadline' | 'provider_unreachable'`) — which means *readiness was never confirmed*, not that the deployment failed. Only `provision_status: 'ready'` on an ACTIVE lease confirms readiness. An ACTIVE lease without any `provision_status` keeps the wait going: every Fred release reports the field whenever the lease's backend answers, so its absence means the provider could not read that backend (unreachable, fenced by its operator, or holding no record). A deadline reached that way says so in its message.

> **Escape hatch.** The same `deployApp` is also exported as a free `fn(ctx, spec, opts)` from `/deploy` for advanced composition. A consumer that already holds a `FredClient` can pass it directly (the client *is* a `FredAuthCtx`); a client-less consumer builds the `providerAuth` port from a bare `Signer` via `createProviderAuth(signer, { chainId })`, then assembles a `FredAuthCtx` from it plus `query`/`chain`/`fetch`/`logger`. `createProviderAuth` and the `FredAuthCtx` / `FredReadCtx` / `ProviderAuthPort` types are all re-exported from `/deploy`. Prefer the bound `client.deployApp` for everyday use.

## Restarting and updating with a command key

SDK clients, MCP servers, and raw HTTP helpers default to released Fred **v0.13**. In this mode restart/update omit `Idempotency-Key` and successful results omit `idempotency_key`, preserving the legacy browser CORS contract. Supplying a key fails locally because v0.13 cannot deduplicate commands. After an uncertain response, inspect `appStatus` and release history before deliberately submitting another command; automatic replay is disabled.

Opt confirmed PR #240 providers into `fredCompatibility: 'pr240'`. Use `pr240` for providers running Fred v0.14, the first release with PR #240's contract, and `v0.13` for Fred v0.13.x. `createFredClient` accepts a global mode or a provider API URL map; unlisted URLs remain on v0.13. The mode is explicit because Fred exposes no reliable capability endpoint. Never use a failed mutation to discover support.

```ts
const client = await createFredClient({
  config,
  walletProvider,
  fredCompatibility: {
    'https://released-provider.example': 'v0.13',
    'https://upgraded-provider.example': 'pr240',
  },
});
```

Deploy and maintenance call options can override the configured mode with `fredCompatibility`. Free functions read the same configuration from `FredAuthCtx`. The exported `FredCompatibility` and `FredCompatibilityConfig` types are available from the SDK root and `/deploy`.

Orchestrated deployment accepts the same configuration on `DeployAppOptions` from `/orchestration`. It snapshots the selected policy before interactive callbacks and validates the resolved provider's manifest before creating a paid lease. `AgentMCPServer` also reads `MANIFEST_FRED_COMPATIBILITY`, with its constructor option taking precedence.

In PR240 mode, restart/update require a canonical lowercase UUIDv4 command key. Helpers generate it using Web Crypto when omitted (including a `getRandomValues` fallback when `randomUUID` is unavailable); `restartApp` and `updateApp` return `idempotency_key`, which is optional in their shared result types. To retain identity even if your process stops or an MCP request is cancelled before its response arrives, generate and persist the key before calling:

```ts
import { createMaintenanceIdempotencyKey } from '@manifest-network/manifest-sdk/deploy';

const idempotencyKey = createMaintenanceIdempotencyKey();
// Persist idempotencyKey alongside the lease and exact final manifest before dispatch.
const result = await client.updateApp(
  { address, leaseUuid, manifest: JSON.stringify(manifest) },
  { fredCompatibility: 'pr240', idempotencyKey, pollOptions: false },
);
```

Use a fresh key for each new logical command. An intentional PR240 retry uses the same key, lease, operation, and exact final payload bytes (including the result of any merge). Changing the command while retaining the key returns a conflict. Since Fred PR #243, a provider keeps the receipts of a lease's 1,024 most recent restarts and updates, plus every command still pending; an exact replay within that window returns its recorded outcome without another replacement. Never reuse a key for a new command: a key Fred has forgotten can still name an earlier release, and the provider then refuses it with a conflict. These guarantees apply only to providers implementing PR #240; opting an older provider into this mode cannot add deduplication and can break cross-origin browser requests.

In PR240 mode, `UPDATE_INDETERMINATE` and `RESTART_INDETERMINATE` mean the POST outcome is uncertain. A 503, timeout, or malformed response can leave a command pending that Fred executes during recovery. Since Fred PR #242, contention with other admitted lifecycle work on the lease also returns 503 rather than a 409 invalid-state refusal. An exact retry with fresh authentication joins the pending command and can keep returning 503 until that work settles. A different key is a separate command, refused while this one is pending. `MAINTENANCE_REQUEST_FAILED` preserves an unsuccessful HTTP response; even an authentication refusal cannot establish the outcome of an earlier attempt using that key. Refresh authentication for an exact retry after a 401. Errors preserve `lease_uuid`, `idempotency_key`, and `operation` in `details`; `outcome: 'accepted'` means Fred acknowledged the command, while `'unknown'` does not establish its admission or rejection. `provider_status` is included only for an actual HTTP status, not local error sentinel 0. Legacy errors retain lease/operation recovery context without a command key or same-key retry guidance; legacy update HTTP 5xx retains `UPDATE_INDETERMINATE`.

Three provider answers are definitive. `details.provider_reason` carries the `reason` of any well-formed Fred error body (the body's `code` must equal the HTTP status), but only these exact status and reason pairs replace the guidance, in `details.next_step` (the raw `ProviderApiError` carries the same details). They still report `outcome: 'unknown'` and keep the automatic-retry veto:

| Status and `provider_reason` | Meaning | Next step |
|---|---|---|
| `410 maintenance_expired` (Fred PR #243) | A newer command superseded this one; Fred settled it without running it | Check status and releases; if still needed, submit a new command with a new key |
| `410 backend_storage_lost` (Fred PR #243) | An operator retired the lease's backend because its storage was irrecoverably lost; the workload and data are gone. Fred ends the lease on chain only in a later reconciliation sweep, which can be deferred, so the lease can still be ACTIVE and billing | No restart, update, or restore can succeed; deploy a new lease and restore data from your own backups. Check the lease's `chainState` with `appStatus`; you can end a lease that is still ACTIVE yourself (`closeLease` on `/orchestration`) instead of waiting |
| `429 maintenance_capacity_reserved` (Fred PR #242) | Fred did not record the command: its shared maintenance capacity is held for tenants without pending work, and you have a command pending on another of your leases on this provider (pending work on the same lease is a `409` conflict instead) | After that work completes, retry the same command and key with fresh authentication; `Retry-After` is only a lower bound |

**Legacy clients on upgraded providers.** A provider running Fred PR #240 or later refuses a keyless restart or update with `400` (`Idempotency-Key header must occur exactly once`) before recording it. In v0.13 mode the error's typed `MAINTENANCE_REQUEST_FAILED` cause, which MCP clients receive directly, states that the command did not run, and `details.next_step` names the fix. Map that provider URL to `'pr240'`: it works on every such provider. A provider still running Fred v0.14 has an alternative: its operator can list your address in `maintenance_legacy_idempotency_tenants`. Fred keys a listed tenant's keyless request by its single-use signed token, so each attempt is a new command with v0.13 semantics. The list holds exact addresses, so it suits only a fixed agent wallet, and Fred removed it after v0.14.3 (PR #312): from then on every restart and update needs the key, so `'pr240'` is the only mode whose restart and update work.

**Image pinning.** Since Fred PR #242, a provider pins each admitted image to its lease and manifest. Resubmitting an unchanged manifest, including an exact retry, reuses the pinned image even if its tag has moved, and a restart reuses it too. To deploy new image content, change the image reference, preferably to a digest (`name@sha256:…`).

After acceptance, waiting errors retain their original diagnosis and add the command context, including `sent: true` for the acknowledged command. Uncertain POST failures do not infer `sent`: a network failure may occur before submission or after the response is lost. The command key and outcome prevent automatic replay independently of that field. `LeaseReadinessUnconfirmedError` preserves its reason and timing fields, `ProviderApiError` with `kind: 'poll_verdict'` preserves a reported failure and its recovery guidance, and signer/configuration errors retain their original `ManifestMCPError` code and details. A call deadline remains a `TimeoutError`; explicit caller cancellation uses `OPERATION_CANCELLED`. `MAINTENANCE_WAIT_FAILED` is the fallback for an otherwise unclassified wait failure. None of these errors undoes the accepted command or authorizes automatic replay.

After an earlier uncertain response, an exact replay can acknowledge a command that is still queued while the old app remains ready. Returned `ready` data and `app_status` describe lease availability; they do not prove that this particular command completed. Reconcile `app_releases` and retain the original command key when recovering.

Raw `restartLease` / `updateLease` accept the key after `allowLoopback`, followed by the optional compatibility mode. For example, use `restartLease(providerUrl, leaseUuid, authToken, fetch, false, key, 'pr240')` or `updateLease(providerUrl, leaseUuid, payload, authToken, fetch, false, key, 'pr240')`. Omitting the mode selects v0.13. Raw errors remain `ProviderApiError` with recovery details and a typed maintenance cause that prevents generic automatic retry. Each request needs fresh ADR-036 authentication even when reusing its command key.

MCP operators select the mode with `MANIFEST_FRED_COMPATIBILITY=pr240`, `v0.13`, or a JSON provider URL map such as `'{"https://upgraded-provider.example":"pr240"}'`. A `FredMCPServer` constructor's `fredCompatibility` option takes precedence over the environment; neither is set by a mutation tool's caller. Under PR240, `restart_app` / `update_app` accept `idempotency_key` and return it in structured success data or JSON error `details`. Omitting it requests a new command, so MCP annotations remain non-idempotent. Under v0.13, supplied keys are rejected and results omit them. The definitive answers above reach MCP clients as `MAINTENANCE_REQUEST_FAILED` with the same `provider_reason` and `next_step` details in either mode.

## Restoring a closed lease

When a lease is CLOSED, EXPIRED or REJECTED and the provider still reports its data as retained, `restoreApp` recovers them onto a **fresh** lease. It is a free function on `/deploy` — **not** a bound `client.*` method — but the `FredClient` *is* a `FredAuthCtx`, so pass the client directly as the first arg:

```ts
import { restoreApp } from '@manifest-network/manifest-sdk/deploy';
import { parseLeaseUuid } from '@manifest-network/manifest-sdk';

const { lease_uuid, status, ready, custom_domain_not_restored } = await restoreApp(
  client,                                          // the FredClient doubles as the FredAuthCtx
  { address, sourceLeaseUuid: parseLeaseUuid(closedLeaseUuid) }, // validate at the boundary
);
```

> **Branding the source id.** `parseLeaseUuid` validates at the trust boundary — use it when `closedLeaseUuid` comes from user input or an external source (a bad id fails fast with `INVALID_ARGUMENT`). If it's already a branded `LeaseUuid` from a prior SDK call (e.g. `client.getLeasesByTenant(...)`), pass it as-is with no cast; reserve the unchecked `asLeaseUuid` for values you already trust (as in the partial-success example above).

It runs as a saga — pre-flight retained-check → create a new lease → `POST /restore` — and returns the new `lease_uuid`, the `source_lease_uuid`, a `status`, the final `ready` status (when the poll converges), and any `custom_domain_not_restored` FQDNs. Compensation cancels the new lease only after a locally known failure or cancellation before the restore POST begins, such as failure to mint its authentication token. Whether a source is restorable (and until when) is surfaced by `appStatus` on the source lease — its result's `fredStatus` object carries `items` / `restore_hint` and, when age-based expiry is configured, `retained_until` (`restoreApp` also fails fast with `RESTORE_NOT_RETAINED` if the source isn't retained). Restore is non-idempotent, so its `RESTORE_*` errors are never automatically retried. `RESTORE_REJECTED` means a failure before the POST was successfully compensated. `RESTORE_RETRYABLE` remains exported for compatibility; current `restoreApp` does not emit it.

**Unknown adoption.** Every exception from the restore POST leaves adoption unknown: all HTTP 4xx/5xx responses, network failures, and malformed 2xx responses. An HTTP status or response text does not establish who produced the response or whether data was adopted; the current protocol supplies no trusted non-adoption verdict. `RESTORE_ORPHAN_COMPENSATION_FAILED` retains its existing code for compatibility, but `details.adoption_status` distinguishes `'unknown'` from `'not_adopted'`. Both carry `lease_uuid`, the legacy `orphaned_lease_uuid`, `source_lease_uuid`, and `source_provider_uuid`. For `'unknown'`, the SDK neither cancels the target nor advises cancellation; `next_action` is `'app_diagnostics'`. Check status and diagnostics for both leases and reconcile with the provider before retrying restore or considering cleanup. Available `provider_status`, `provider_error_kind`, and `retry_after_ms` fields are diagnostic only: even HTTP 429 with `Retry-After` does not authorize replay. **PENDING alone is not evidence of non-adoption.** Fred after v0.14.3 (PR #372) adds one source of positive evidence: repeat the POST yourself with `restoreLease(providerUrl, lease_uuid, source_lease_uuid, freshToken)`. Such a provider answers `409 target_busy` while the first restore runs and `202` once a backend accepted it, even after the target became ACTIVE. That `202` says a backend accepted this restore, not that it finished or succeeded, so read the target's status as after any `202`. **A refusal is not evidence of non-adoption.** Fred looks for a repeat only while the target is ACTIVE: a target that adopted the data and has since closed, through credit exhaustion for example, gets `409 target_not_pending` like one that was never restored, and Fred through v0.14.3 refuses every non-PENDING target that way. After a refusal, still check the target's status and the source's retention. `restoreApp` never repeats the POST: every call creates a new target. A failed compensation after a locally known failure before the POST instead reports `'not_adopted'` and advises checking the chain state before cancelling a still-PENDING lease.

**Cancelling a restore.** Pass `signal` (or a `timeout`) in the third argument. Where the cancel lands decides the outcome: **before** the create-lease broadcast it rejects with the signal’s abort reason (normally `AbortError`, or `TimeoutError` for a deadline), with zero side effects; **after lease creation but before the restore POST**, the fresh lease already reserves credit, so the saga rolls it back with a compensating `cancel-lease` and throws `OPERATION_CANCELLED` carrying `details.lease_uuid` and `rolled_back: true` (falling back to `RESTORE_ORPHAN_COMPENSATION_FAILED` with `adoption_status: 'not_adopted'` if that cancel fails). The POST itself is allowed to settle; an exception takes the unknown-adoption path above and never triggers compensation. Once it has committed, a cancel is never compensated — the volumes are adopted, and tearing the lease down would lose them. Cancelling the readiness wait throws `OPERATION_CANCELLED` with `lease_uuid`, `source_lease_uuid`, `committed: true`, `restore_status`, and the original `reason` in `details`; the lease IDs are also logged to stderr because a cancelled MCP request may receive no response.

## Watching live status

`waitForLeaseStatus` watches the provider until the lease reaches a **terminal** state, then resolves with the final status (a converging wait — the viem `waitFor*` / cosmjs `signAndBroadcast` shape). It resolves for a *failure* terminal too; check with `isLeaseFailureTerminal`, and reject/observe as you wish. An ACTIVE lease is a success terminal only with `provision_status: 'ready'`; without any `provision_status` the wait continues, as `pollLeaseUntilReady` does. Aborting the `signal` rejects the promise.

Readiness is an **allowlist**: only a provider-reported `ready` on an ACTIVE lease resolves as success. A status this client does not recognize — including one added by a newer provider — keeps the wait running rather than being reported as a healthy deploy, and the deadline rejection names the last status seen.

One terminal deserves a different response from the rest. A **retained** lease has been torn down with its volumes kept: the deployment is gone and the lease is closed, but the data can be recovered — onto a *fresh* lease, never this one — until `retained_until` passes.

```ts
import { isLeaseFailureTerminal, restoreApp } from '@manifest-network/manifest-sdk/deploy';

const controller = new AbortController();
const final = await client.waitForLeaseStatus(leaseUuid, {
  onStatus: (s) => console.log('progress:', s.state), // intermediate updates only
  timeout: 120_000,
  signal: controller.signal, // optional; abort rejects with signal.reason
});
if (isLeaseFailureTerminal(final)) {
  if (final.provision_status === 'retained') {
    // Recoverable until final.retained_until — restoreApp creates a NEW lease (see above).
    await restoreApp(client, { address, sourceLeaseUuid: leaseUuid });
  } else {
    throw new Error(`deploy failed: ${final.state}/${final.provision_status}`);
  }
}
```

## Catalog and SKU resolution

```ts
import { checkDeploymentReadiness } from '@manifest-network/manifest-sdk/catalog';

const catalog = await client.browseCatalog(); // bound — providers + SKUs + health, one call
const ready = await checkDeploymentReadiness(client, await client.chain.getAddress(), {
  size: 'docker-micro',
  image: 'nginx:1.25',
});
```

`browseCatalog` is a bound client method; `checkDeploymentReadiness` is a free `fn(ctx, address, input)` on `/catalog` (the client itself is a valid `ctx`). When a tier name maps to more than one provider's SKU, `resolveSku` throws `ManifestMCPErrorCode.SKU_AMBIGUOUS` with `details.candidates` — render a picker, then re-deploy pinning `skuUuid` + `providerUuid` on the spec. `client.resolveSku(...)` / `client.listSkuCandidates(...)` are bound; they're also free fns on `@manifest-network/manifest-sdk/catalog`.

## Building manifests

If you build the manifest yourself (e.g. a UI editor) rather than letting `deployApp` derive it, the builders are on `/deploy`:

```ts
import { buildManifest, buildStackManifest, mergeManifest, validateManifest } from '@manifest-network/manifest-sdk/deploy';
import type { PortConfig } from '@manifest-network/manifest-sdk/deploy';

const ingress: PortConfig = { ingress: true };
const manifest = buildManifest({ image: 'nginx:1.25', ports: { '80/tcp': ingress }, env: { FOO: 'bar' } });
```

`mergeManifest` applies UI-shaped edits onto an existing manifest while preserving fields the editor doesn't touch; `validateManifest` / `parseStackManifest` / `getServiceNames` support preview UIs. `validateManifest(value, compatibility?)` and `buildManifestPreview(input, compatibility?)` default to v0.13; pass `'pr240'` for its stricter Compose/Unicode reserved-label and user-syntax rules. Preview results name the applied policy in `validation.fred_compatibility`, including on invalid candidates. Deploy/update select policy using the resolved provider URL before any mutation. Standalone MCP preview inherits a configured global mode; with a provider map it uses v0.13 because no provider has been selected yet. Preview success therefore does not replace deployment validation. Orchestrated deployment resolves the selected provider's policy before previewing, repeats this after plan edits, and exposes the result through `Plan.manifestValidation` and the rendered confirmation plan. Vendored schema artifacts remain pinned to PR240 for source-drift checks, independently of the runtime default.

A deploy accepts at most **1 MiB** of manifest JSON. Update sends the manifest base64-encoded inside a JSON request, so its maximum raw manifest is **786,420 bytes**; both limits fit Fred's default 1 MiB inbound request cap exactly. When sending raw JSON, integer fields must use integer tokens (`3`, `1000000000`), not mathematically integral decimal/exponent spellings (`3.0`, `1e9`), because Fred decodes them into Go integer types.

## `fetch` injection, CORS, and the SSRF guard

On **Node**, prefer `createFredClientNode` from the `/node` subpath — it injects an SSRF-guarded `fetch` by default (provider URLs come from on-chain SKU records, an SSRF surface):

```ts
import { createFredClientNode } from '@manifest-network/manifest-sdk/node';

const client = await createFredClientNode({ config, walletProvider });
```

The base `createFredClient` does not guard *at connect time* by default and warns once on Node. Explicitly injecting any `fetch` opts **out** of the connect guard and its missing-guard warning; a plain `globalThis.fetch` stays unguarded, so pass it only as a deliberate opt-out. Wrap `createGuardedFetch()` from `/node` to compose. In the browser, inject a CORS-aware `fetch`; the connect-time request-blocking guard is a Node concern. (`MANIFEST_FRED_FETCH_GUARDED` is MCP-server-only — the library escape hatch is `opts.fetch`.)

Separately, provider-URL **string** SSRF classification is always on (browser included): `validateProviderUrl` default-denies a provider `apiUrl` that is a literal private/internal/loopback/metadata IP. For URLs you validate yourself — e.g. a provider **WebSocket** URL in the browser, where the native `WebSocket` has no connect-time guard (on Node, `createFredClientNode` guards the WebSocket transport too via `createNodeEventTransport`) — use the exported predicate:

```ts
import { isUrlSsrfSafe } from '@manifest-network/manifest-sdk/deploy';

if (!isUrlSsrfSafe(wsUrl)) throw new Error('unsafe provider WebSocket URL');
```

It fails open on DNS hostnames (defense-in-depth; only the Node connect guard / the browser's Private Network Access catches a hostname that resolves internally), so pair it with the connect guard on Node.

Deploying against a **local/dev provider** on `localhost`? The default-deny would reject it — pass `createFredClient({ allowLoopback: true })` (also on `createFredClientNode`), a narrow opt-in that permits loopback only, never RFC1918/metadata. Leave it off (the default) in production.

Provider HTTP requests refuse all redirects, including redirects within the same origin. Configure the canonical provider API URL so manifests and credentials are never replayed to a redirected URL. This policy also applies to custom fetch functions, which must honor `RequestInit.redirect`; a redirect surfaces as a non-transient `ProviderApiError` with `kind: 'redirect'`.

## Errors

Most failures throw `ManifestMCPError` with a `code` from `ManifestMCPErrorCode` (e.g. `INVALID_ARGUMENT`, `SKU_AMBIGUOUS`, `TX_FAILED`, `OPERATION_CANCELLED`); provider HTTP failures throw a separate `ProviderApiError` that carries `status`, `kind` and — when the provider sent one — `retryAfterMs`, not a `code` (see the guard below). Branch on `code` (or the typed guards), not message text. Before logging an error's `details`, pass it through `sanitizeForLogging` (exported from the root) to redact sensitive fields.

**What retries, and what doesn't.** `cosmosQuery` (`/chain`) retries eligible transient query failures with exponential backoff — by default, 3 retries, 1s base, 10s cap. It acquires the client before that retry loop; client initialization owns its separate connection retries. Typed SDK `/reads` helpers such as `getBalance` and `getLease` apply rate limiting and cancellation but do not add query-call retries, including over LCD. Transaction retry loops honor structured safety verdicts; raw broadcast failures become non-retryable `TX_FAILED` errors.

**Verification after a mutation.** `manageDomain` set/clear and `closeLease` retain the successful mutation receipt if subsequent verification fails. The fresh `ManifestMCPError` preserves readable verification code/message values and the original error in a non-enumerable cause chain. If reading the code throws, it uses `QUERY_FAILED`; if formatting the message throws, it uses `Verification error message unavailable`. Each fallback preserves the other readable field. SDK callers should no longer depend on the upstream error's object identity.

Its `details` include `lease_uuid` and, when the mutation supplied a transaction receipt, `sent: true`, `transaction_hash`, `transaction_confirmed`, and `transaction_code` if the receipt supplies one. Domain errors also retain `service_name` / `custom_domain`; close errors retain `stop_outcome` / `lease_state`. These values describe the mutation receipt, not a successfully verified final state. An unconfirmed receipt is not evidence of committed execution; a domain receipt's code can be CheckTx, while an unconfirmed stop receipt supplies no code.

Canonical receipt fields in the outer details come only from the actual receipt; fields it does not supply are omitted. Equivalent case or separator spellings (such as `transactionHash`), spellings exposed by MCP display cleanup, the hash alias `txHash`, and the native receipt names `confirmed` and `outcome` are reserved too. Free-form `rejection_reason` is excluded from outer details, including foreign values and equivalent spellings. Generic fields such as `code`, bare `hash` and `committed` remain query diagnostics; use the qualified `transaction_code`, `transaction_confirmed` and `stop_outcome` fields for the mutation receipt. Only enumerable data properties are copied from query details; accessors are omitted, and diagnostics that cannot be inspected safely are kept only in the original cause. The original query details, including their own submission or partial-outcome evidence, remain accessible through that cause and still govern retry classification.

A receipt-bearing verification failure is terminal to `withRetry`, even when its query cause is transient. Use the returned hash and lease ID to inspect transaction and lease/domain state before deciding whether another mutation is needed; retry only the verification read when appropriate. Read-only `manageDomain` lookup is unchanged. An `already_inactive` close preserves outcome/state without a successful transaction receipt. When it follows a failed blocking attempt and terminal re-query, the failure also carries `details.reconciliation`, described below. Explicit `reconciliation.sent: true` adds the outer `sent: true` retry veto. Without that evidence, normal classification applies to the preserved verification cause; terminal state and missing hash establish neither submission nor non-submission. `closeLease` also forwards the same optional snapshot as `CloseLeaseResult.reconciliation` on a verified-terminal success and to `onComplete`. That field is absent when `stopApp` supplied no snapshot, including ordinary stopped/cancelled receipts and terminal pre-query no-ops.

**Reconciled teardown attempts.** Core/SDK `stopApp` adds an optional, frozen `reconciliation` snapshot to `already_inactive` after a caught blocking failure converges to terminal state. A terminal pre-query has no snapshot. If a failed PENDING cancellation instead re-queries ACTIVE, `stopApp` still rejects with `TX_FAILED`; its fresh error now carries `details.lease_uuid` and `details.reconciliation`, plus `details.sent: true` only when the snapshot establishes submission. It does not automatically escalate cancel to close. The exported `StopAppReconciliation` retains the original thrown value in non-enumerable `error`, without mutating it. Its optional enumerable fields are `errorCode`, `sent`, `transactionHash`, `transactionCode`, `transactionHeight` and `transactionConfirmed`. Only known error codes, explicit booleans, 64-character hexadecimal hashes, safe integer codes and bounded decimal heights are copied from own data properties. Invalid or inaccessible metadata is omitted. Generic `code`, `height` and `confirmed` become qualified transaction fields only alongside explicit `sent: true`; a preparation error carrying those names alone does not supply transaction facts. A validated qualified `transactionHash` can survive independently, and a hash alone does not establish inclusion. A first-party failed DeliverTx supplies `sent: true`, `transactionConfirmed: true`, hash/code/height: confirmation means inclusion of a **failed** transaction, not successful teardown. Both `cosmosTx` and `executeTx` failed-DeliverTx builders set `details.sent: true` and `details.confirmed: true` at the point that response is received. Preparation or broadcast failures without explicit metadata remain unknown; `TX_FAILED` alone does not classify the submission stage.

**Failures after accepted submission.** SDK-created signing clients snapshot the signed transaction bytes and compute their SHA-256 hash before native CheckTx submission. After native acceptance, they compare the returned hash with that digest. A returned hash of the wrong length or value fails before any transaction lookup, retaining the local hash. If the blocking inclusion timer or a later transaction lookup rejects, `cosmosTx` and `executeTx` preserve `details.sent: true`, `details.transactionHash`, operation attribution and a non-enumerable cause chain to the original thrown value. The error is non-retryable `TX_FAILED`; a readable structured `OPERATION_CANCELLED` thrown by a custom lookup retains that code. No confirmation, transaction code or height is inferred. The local hash wins over conflicting RPC/error metadata. A raw timeout, exception class or claimed `txId` alone supplies no evidence; failures before observed acceptance (including undecodable CheckTx responses) and overridden broadcast implementations keep their existing behavior. SYNC-only calls are unchanged. Caller cancellation also preserves an already-observed local hash on the supported native path, as described under [Cancellation](#cancellation). Terminal teardown reconciliation can forward the sparse `{errorCode, sent, transactionHash}` snapshot, preserving retry protection without claiming inclusion; deliberate caller cancellation bypasses that reconciliation.

Later close-verification failures and completed cancel/close deploy-recovery errors retain this snapshot as `details.reconciliation`. Its transaction fields describe the failed attempt separately from top-level successful-receipt fields and observed `lease_state`. The later verification error remains the cause; the earlier teardown error is available only through `reconciliation.error`. The retry classifier does not traverse that sibling error. The snapshot's explicit `sent: true` supplies the submission veto, while existing verification causes keep their normal vetoes. No raw message, rawLog, stack or arbitrary error details from the earlier failure enter the snapshot's JSON/MCP projection. SDK callers can inspect the retained error directly and should sanitize it before logging. Reconciliation aliases in verification details are reserved just like receipt fields.

Catch the orchestration's rejected promise to observe every failure. After a successful domain mutation or close result, verification query acquisition/execution failures and ordinary domain-mismatch or non-terminal/missing-lease results invoke `onFailure`; unexpected non-SDK errors elsewhere in decoding or verifier spec/result validation become `QUERY_FAILED` without an additional failure callback. A close verifier success result missing its required state instead throws `TX_FAILED` without that callback. These post-mutation failures retain the mutation receipt and original cause through the outer wrapper. Query failure callbacks use the same guarded message formatting, so a throwing message accessor does not replace the original query failure.

Read-only domain lookup has no mutation receipt or outer verification wrapper. A structured `OPERATION_CANCELLED` bypasses `onFailure`, and an unclaimed domain returns `{ lease: null }`. Other lookup acquisition/query failures invoke `onFailure`; structured SDK errors pass through unchanged, while plain errors become `QUERY_FAILED` without the post-mutation cause-preservation contract.

**Provider HTTP mutations do not auto-retry.** Upload and restore can have ambiguous side effects. Restart/update use a durable command key, but retries must retain that key and the exact command; a generic retry that omits the key creates new work. Maintenance errors carry recovery context and veto automatic retries. The one exception is the readiness poll (`pollLeaseUntilReady`, and therefore `waitForAppReady` / `deployApp`), which tolerates `PollOptions.maxConsecutiveFailures` consecutive status-read failures (default 3, reset on every successful read) and honours a `Retry-After` header before its next attempt. If you want retries around an idempotent provider read of your own, wrap it yourself — `isTransientProviderError` (`/deploy`) is the same classifier the poll uses.

**HTTP 408 and 425 on reads.** Without a gRPC verdict, a `QUERY_FAILED` error with numeric `details.httpStatus: 408` permits retry, consistent with [RFC 9110 §15.5.9](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.9). LCD queries routed through `cosmosQuery` use its existing query-call retry loop and acquire a rate-limit token per attempt; faucet `GET /status` requires an explicit caller retry loop, as shown below. Both respect that loop's configured budget, including `maxRetries: 0`. Classification alone does not add retries to typed `/reads` helpers. The allowance does not apply to other error categories or a status mentioned only in message text.

HTTP-only 425 remains terminal because [RFC 8470 §5.2](https://www.rfc-editor.org/rfc/rfc8470.html#section-5.2) requires a retry to avoid TLS early data. [Fetch's `RequestInit`](https://fetch.spec.whatwg.org/#requestinit) exposes no control for that requirement, and the SDK does not establish it for injected fetches or its LCD Axios transport. Existing gRPC precedence remains: a transient gRPC verdict can authorize retry even with HTTP 425, subject to the cancellation and protected-outcome checks below.

**Transport deadlines.** The SDK exports the `TransportErrorDetails` type with optional `transportCode: 'ETIMEDOUT'`. Identity checks and faucet `GET /status` attach this detail to existing `RPC_CONNECTION_FAILED` or `QUERY_FAILED` errors only when their own fresh per-attempt signal caused a transport timeout, including during body reads. The marker authorizes retry classification for that read/connection attempt; it must never describe caller cancellation, a whole-operation deadline or a mutating request. An unclassified native `TimeoutError` or `AbortError` is not automatically retryable. Permanent HTTP/gRPC verdicts, permanent errors, partial outcomes and submitted transactions anywhere in the cause chain veto retry. A transient status cannot override a native abort unless an enclosing transport marker establishes ownership.

Import `withRetry` and `isRetryableError` from the SDK root so they use the same pinned core dependency as the SDK's error producers. Private normalization and redaction provenance belongs to the core module instance that created it; duplicate core installations or cloning/serialization do not transfer that state. Share one resolved core package across SDK and direct consumers. For a custom retry loop, `isRetryableError(error, { signal })` returns false once the overall signal aborts. `withRetry` accepts the same signal through `RetryOptions.signal` to prevent further attempts and interrupt backoff. Pass it to the operation's transport as well: the wrapper does not race opaque in-flight work or discard a successful result, even if the callback ignores cancellation. Keep one retry owner per operation; do not wrap an operation that already retries internally.

**Custom error inspection.** If inspecting an error or its standard `.cause` chain throws (for example, a throwing accessor or revoked proxy), `isRetryableError` returns false. `withRetry` then rejects with that exact original error without another attempt or `onRetry` call, including when `maxRetries` is zero. Classification never authorizes retry from a partially inspected chain. Established outer permanent/submitted verdicts can skip irrelevant causes. This boundary applies to errors received by the retry helpers; it does not change diagnostic handling inside a producer before the error reaches them. `AggregateError.errors` and other grouped/sibling errors are not traversed.

Preserving the original rejection means consumers of `withRetry` may receive an unreadable value where older versions accidentally exposed a readable inspection exception. Custom consumers must guard their own diagnostic reads; retry classification does not make arbitrary errors safe to inspect.

Client-manager connection catches preserve SDK identity only when code/message are strings, shallow details (including named consumer fields) can be read, and retry inspection succeeds. A non-string Error message uses the fixed fallback instead of introducing retryable prose through coercion. Failures confined to incidental detail properties or enumeration preserve the readable code/message, any string name, and safe details when the details value, named consumer fields, name and cause can be read and retry inspection succeeds. When retry inspection succeeds and the existing cause can be read, normalization copies that cause before evaluating the repaired verdict. This also covers unreadable attribution-only fields such as `details.module`: a submitted, partial or permanent cause remains attached, with its original recovery facts, even when the outer message is transient. Configured `url`/`rpcUrl` fills missing endpoint context; supplied readable endpoint details retain precedence. If details, named fields, name or cause cannot be read, an independently non-retryable normalized verdict (such as cancellation or invalid configuration) survives; a failed retry inspection prevents cause copying. Otherwise the catch uses conservative `RPC_CONNECTION_FAILED`, endpoint-only details, `Error message unavailable`, and no cause. This includes an otherwise neutral SDK error with an unreadable `details.module` and a readable transient cause such as `ECONNRESET`: copying that cause makes the incomplete reconstruction retryable, so the fallback discards its original code/message, other details and cause. A submitted, partial or permanent cause instead keeps the reconstruction non-retryable and survives. Unreadable code/message also use that fallback.

This also governs connection failures surfaced by `createFredClient` and `createFredClientNode`, which delegate to the core factories; hostile SDK errors have no unconditional identity-preservation guarantee. It covers wallet signer acquisition before the connection retry loop. The checks do not recursively validate arbitrary nested diagnostic values or make state-changing custom accessors safe. A custom identity-abort error with unreadable diagnostics can lose the specific timeout message and `ETIMEDOUT` detail during connection normalization, yielding the generic endpoint-only fallback. ENG-983 tracks evaluation of safe timeout diagnostics; the Fred factories do not provide a stronger attribution guarantee.

A repaired connection error whose retry inspection succeeded follows the normal cause-chain rules. An ordinary diagnostic with no transient signal is non-retryable alone but can be retried by an enclosing transient error; an enclosing owned `ETIMEDOUT` can authorize a nested native cancellation. For a non-retryable repair, Cosmos attribution preserves the cancellation name and existing cause instead of treating the repair itself as permanent. Repairs that are already retryable retain the existing attribution behavior, which omits their cause; this change does not expose previously hidden transient causes to an outer retry loop. Permanent codes/statuses and submitted/partial outcomes still veto the enclosing operation. Failed classifier inspection remains a separate conservative veto: an envelope carrying that provenance is also non-retryable as an enclosing error's cause.

Cosmos query, fee estimation, build-context and transaction attribution guard diagnostic reads independently, retaining readable text and operation context. Diagnostic read failures during transaction attribution and malformed SDK code/message produce non-retryable `TX_FAILED`; this fallback preserves safe own-data submission/recovery fields, including a valid hash and independently validated receipt fields. Receipt facts are not inferred from a hash alone. Cosmos envelopes normalized after failed inspection or a non-string message remain non-retryable even if readable details or the retained original cause contain a transient signal. A malformed SDK code also makes normalization non-retryable; when that is the only defect on a read leg, the envelope uses the operation fallback code without adding a cause. This conservative malformed-input rule prevents fallback-code changes from authorizing retries such as HTTP 408. Readable attribution keeps existing spread semantics. If redaction changes a message, private lexical decisions retain its retry policy without storing the original diagnostic text; replacing the displayed message restores normal text classification. Agent recovery wrappers use their caller's fallback verdict when message inspection/coercion fails; a readable contextual wrapper may retain the original cause when its omission would lose a non-retryable verdict within the supported standard Error chain. Non-Error causes are diagnostic only: a thrown string such as `fetch failed` can still become retryable through contextual coercion because cause traversal stops at non-Errors. ENG-983 owns that existing thrown-value policy gap. Retry vetoes established by connection repair also survive subsequent Cosmos attribution.

Cosmos attribution, owned-broadcast attribution and agent `contextualError` apply the existing whole-string mnemonic heuristic before adding their prefixes. Detection checks both the original whitespace-separated text and a control-free candidate, preserving CR/VT/FF/Unicode separators as well as recognizing terminal/bidi-wrapped text. This is not a general detector for embedded secrets, and it does not cover every diagnostic prefix. ENG-271 tracks the remaining connection, direct transaction/read and orchestration prefixes, MCP response/notification sinks, embedded-secret detection, non-whitespace controls used as word separators, and stderr log hygiene.

Fred deploy diagnostics preserve independently readable terminal/readiness verdicts and known lease context. Restore's pre-POST token-failure and compensation formatting also guard unreadable messages. Later restore POST/poll diagnostics and terminal-error `withContext` are not fully guarded; ENG-996 tracks those remaining recovery boundaries. Agent deployment classification preserves independently readable partial-success evidence, but missing paid-lease context and hidden outcome flags can still allow retries (ENG-1000); do not assume a whole paid orchestration is safe to retry. MCP tools retain bounded, sanitized JSON responses and safely extracted serialization-failure reasons. Fred resources reject with a fresh readable error, a bounded sanitized message (including function, plain-object and cross-realm message fields), a readable numeric protocol code, and no arbitrary diagnostic data. Non-Error objects/functions without a string message use `Internal error`. Errors whose message is an object or function use the same fallback; primitive Error messages retain their string formatting. Producer-side timeout/faucet/LCD and `executeTx` diagnostic inspection before retry, plus cross-realm not-found classification, remain separately tracked in ENG-983.

Faucet status does not retry internally, so an application can wrap this idempotent read explicitly. This example combines the helper's fresh 10-second deadline with a 30-second budget for the entire retry sequence. Passing the overall signal to the injected fetch cancels the in-flight request; passing it to `withRetry` stops backoff and later attempts:

```ts
import { withRetry } from '@manifest-network/manifest-sdk';
import { fetchFaucetStatus } from '@manifest-network/manifest-sdk/faucet';

const signal = AbortSignal.timeout(30_000);
const fetchWithCancellation: typeof globalThis.fetch = (input, init) =>
  fetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });

const status = await withRetry(
  () => fetchFaucetStatus(faucetUrl, fetchWithCancellation),
  { signal, config: { maxRetries: 2 }, operationName: 'faucet status' },
);
```

Do not apply this wrapper to `requestFaucetCredit` or `requestFaucet`: the credit POST can already have succeeded when its response is lost. Their behavior is unchanged.

Where a public narrowing guard is available, prefer it over `instanceof` (unreliable across duplicate package copies) or hand-rolled `code` checks:

```ts
import { isSkuAmbiguousError, ProviderApiError } from '@manifest-network/manifest-sdk';

try {
  await client.deployApp(spec);
} catch (err) {
  if (isSkuAmbiguousError(err)) {
    // err.details is narrowed to { reason: 'AMBIGUOUS_SKU_NAME', size, candidates }
    renderSkuPicker(err.details.candidates);
  } else if (ProviderApiError.isProviderApiError(err) && err.status === 409) {
    // typed provider HTTP error — dual-package-safe brand guard, exposes err.status
    handleConflict(err);
  } else {
    throw err;
  }
}
```

## Cancellation

Every typed read and transaction takes an optional trailing options bag with `signal` (an `AbortSignal`) and `timeout` (a per-call deadline in ms). Either aborts the operation; passing both composes them, and the abort reason tells you which fired — a `TimeoutError` for the deadline, your own reason for a caller cancel.

**Detect a cancellation from `signal.aborted`, never from the thrown value's type, `name`, or message.** The value a cancelled read rejects with need not be an `Error`, and over MCP it usually is not: the cancellation notification's `reason` is an optional *string*, and when an MCP client's own request timeout fires it cancels with `String(err)` — so what reaches you is the bare string `McpError: MCP error -32001: Request timed out`, with no `message` and no `stack`.

That is deliberate, and it splits by layer:

- **Reads and provider transport reject with your own abort reason, verbatim and unwrapped** — what the WHATWG DOM standard asks of an API that accepts an `AbortSignal`. Only a reason carrying *nothing at all* (`null`, or `undefined` from a foreign/polyfilled signal) is replaced with the spec's `AbortError`; an empty string is a value you chose and travels through. At the MCP tool boundary this surfaces under `code: 'UNKNOWN'`, because only a `ManifestMCPError` carries a code.
- **Transactions and orchestrated flows wrap** into `ManifestMCPError(OPERATION_CANCELLED)`. A cancellation keeps the original under `details.reason` when that path has a reason to preserve, following the convention used by Node's promise APIs. Operation-specific outcomes add their own structured fields: a compensated restore carries `details.lease_uuid` and `rolled_back`; a completed deploy recovery carries `lease_uuid` and `recovery_outcome`, with terminal recovery also reporting `stop_outcome` and `lease_state` (`transaction_hash` is present for `stopped` / `cancelled` and absent for `already_inactive`); readiness cancellation carries its partial-lease diagnostics. **`details.sent` records submission evidence** at the transaction seam (`executeTx` and the on-chain tx helpers); domain/close verification failures also carry `sent: true` when they retain an actual mutation receipt, and close verification or deploy recovery carries it when a reconciliation snapshot explicitly establishes submission. Re-query the chain before retrying a submitted mutation. Do not require `reason`, or branch on `sent`, for every orchestration error.

Two things worth knowing about `timeout`:

- It is **one deadline for the whole operation**, not per attempt. The signal is resolved once and threaded down, so a retry ladder underneath inherits the already-elapsed budget. Size it for the worst-case ladder.
- Supplying `timeout` **together with** `signal` composes them, and the DOM spec requires a composite to keep its sources alive — the timeout signal and its armed timer stay pinned for the full duration no matter when the call finishes. A `{ signal, timeout: 600_000 }` call that returns in 50 ms still holds both for ten minutes. A lone `timeout` is not composed and is reclaimed normally.

A malformed `timeout` (non-integer, `0` or negative, or above the 32-bit `2147483647` ms ceiling) throws `INVALID_CONFIG` before anything is dispatched — it consumes no rate-limit token and sends no transaction. The ceiling is not cosmetic: a larger delay does not fail, it silently becomes a **1 ms** deadline.

```ts
const controller = new AbortController();
const stop = () => controller.abort('user navigated away'); // any value; a string is fine

try {
  await client.getLease(leaseUuid, { signal: controller.signal, timeout: 30_000 });
} catch (err) {
  if (controller.signal.aborted) return; // ← the check that always works
  throw err;
}
```

Cancelling also aborts the SDK's own rate-limit wait without consuming a future token. Transactions check cancellation after lock waits, client acquisition, simulation, and between retries, then immediately before entering CosmJS's signing/broadcast operation. Cancellation during preparation reports `details.sent: false` and prevents the abandoned operation from broadcasting later. Once the opaque CosmJS signing/broadcast operation starts, cancellation reports `details.sent: true` conservatively: it may still commit, so reconcile before retrying. This applies to `executeTx`, the typed transaction helpers, and the final optional `CallOptions` argument to `cosmosTx`. Underlying RPC reads and an already-started CosmJS submission still run to completion because their APIs accept no `AbortSignal`.

On the supported native `signAndBroadcast`/broadcast path, cancellation includes `details.transactionHash` when this operation observed successful native CheckTx acceptance before the abort. The hash is computed from the submitted bytes; it does not imply inclusion or execution success. Cancellation still settles promptly with the exact `details.reason`: it does not wait for acceptance, and later observations cannot add a hash to an already-returned error. Custom `signAndBroadcast` or broadcast implementations, SYNC-only calls and opaque compatibility callbacks gain no cancellation hash. A missing hash does not establish non-submission. `stopApp` passes deliberate cancellation through without a terminal-state re-query or reconciliation snapshot.

This cancellation snapshot carries the caller's reason and known submission identity, not the abandoned poll's later failure. If an RPC hash mismatch is detected but cancellation wins during the native polling delay, the error still retains the local digest; it does not report the mismatch separately. Custom `signAndBroadcast` wrappers, including wrappers that delegate to the native method, keep their existing raw or cached-sequence receiver and remain outside cancellation-hash observation.

## Orchestration tier (optional)

The universal `@manifest-network/manifest-sdk/orchestration` subpath adds four plan → confirm → recover flows on top of the capability tier (`deployApp`, `manageDomain`, `closeLease`, `troubleshootDeployment`), plus `loadChainDenomMap`, a loader/helper that preloads chain-data for denom humanization. The four orchestrators are **callback-driven** — `fn(input, callbacks, opts)` with `onPlan` / `onConfirm` / `onProgress` — a different shape from the capability tier's `fn(ctx, input)`, so the host can drive a human-in-the-loop UI. Browser code can import the subpath; only `deployApp(spec, callbacks, { dataDir })` (manifest persistence via filesystem/crypto/path) and `loadChainDenomMap(path)` (filesystem-backed chain data) require Node when invoked. Omit those Node-only options in browser flows.

For orchestrated deploy recovery, an accepted `retry_set_domain` returns the normal `DeployResult`. Completed `salvage_without_domain`, `cancel_lease`, and `close_lease` choices end that invocation with non-retryable `OPERATION_CANCELLED`: `details.recovery_outcome` identifies the selected choice and `details.lease_uuid` identifies the existing lease. Terminal choices additionally expose `details.stop_outcome` and `details.lease_state`. `details.transaction_hash` is present exactly when `stop_outcome` is `stopped` or `cancelled`, and absent for `already_inactive` (including post-broadcast terminal reconciliation). An `already_inactive` result following a failed blocking teardown also retains `details.reconciliation` and adds `details.sent: true` when that snapshot explicitly establishes submission; the failed attempt's hash stays inside the snapshot. Salvage intentionally retains the live, billing lease, so callers must not treat this error as a failed transaction or blindly redeploy.

The orchestration `deployApp` has one additional `DEPLOY_READINESS_UNCONFIRMED` shape: readiness returned, but the canonical final provider state was absent, malformed, or non-ACTIVE. It is positively identified by `details.readiness_reason === 'final_state_mismatch'`; `details.state_source` and bounded `details.observed_state` carry the diagnostic. Apply the wait-and-recheck branch above only to poll-side uncertainty (`failedStep === 'poll'` or `poll_reason`). For final-state disagreement, inspect status and diagnostics, preserve the existing lease, and report a persistent provider/client mismatch instead of automatically waiting or redeploying.

## Low-level escape hatch

For raw chain access beyond the typed surface, the root re-exports `CosmosClientManager` (the keyed connection manager) — though for raw on-chain message broadcasting, prefer `executeTx`, which is typed and handles atomicity/serialization.

When you need the generic tier-2 query/tx primitives themselves, the `@manifest-network/manifest-sdk/chain` subpath re-exports `cosmosQuery` and `cosmosTx` (from **core**) — the raw `(module, subcommand, args)` primitives behind the `cosmos_query` / `cosmos_tx` tools, for when a read or message isn't covered by the branded `/reads` + `/deploy` surface:

```ts
import { cosmosQuery, cosmosTx } from '@manifest-network/manifest-sdk/chain';
```

> The stringly, JSON-shaped `cosmos_query` / `cosmos_tx` **tools** are the MCP-server face in the separate `@manifest-network/manifest-mcp-{chain,lease,fred}` packages, for LLM/agent hosts; the `/chain` subpath above exposes their typed primitives directly, not that JSON tool wrapper.

### Raw manifestjs queries — `client.query`

You do **not** need a second manifestjs LCD/RPC client for reads the SDK doesn't wrap. The read client already exposes manifestjs's own **typed** query tree at `client.query` — one client, two layers:

```ts
const client = await createManifestReadClient({ config: { chainId, restUrl } });

// Typed SDK read — branded, rate-limited, not-found-aware:
const lease = await client.getLease(leaseUuid);          // BrandedLease | null

// Raw manifestjs passthrough for a 1:1 read with no typed wrapper:
const { creditAddress } = await client.query.liftedinit.billing.v1.creditAddress({ tenant });
const { balance } = await client.query.cosmos.bank.v1beta1.balance({ address, denom: 'umfx' });
```

- **Already decoded.** `client.query` responses are typed objects with **numeric** enum fields (a lease's `state` is `2`, not the LCD string `"LEASE_STATE_ACTIVE"`) — no hand-rolled `lcdConvert` / enum-fixup needed. This is transport-agnostic: over REST the adapter runs `snakeToCamelDeep` + protobuf `fromJSON`; over RPC the Telescope client returns already-decoded objects. Either way the shape is the same.
- **`client.query` bypasses the rate limiter.** Only the typed reads (`getLease`, `getBalance`, …) acquire a token from the client's token bucket. Prefer a typed read where one exists; reach for `client.query` for the 1:1 passthroughs (`creditAccount`, `creditAddress`, single-denom `bank.balance`, …) that have no branded wrapper — wrapping those would just re-implement manifestjs.
- **CosmWasm query bytes.** `smartContractState().data` contains UTF-8 JSON bytes for any valid JSON value, including strings, numbers, booleans and null; decode the bytes and parse the JSON to recover the contract result. Contract-defined object keys are preserved. `rawContractState().data` instead contains raw bytes and need not be valid UTF-8 or JSON.
- **Unsupported over REST.** `cosmos.orm.query.v1alpha1` and `liftedinit.manifest.v1` throw `UNSUPPORTED_QUERY` on property access (no LCD support / no query service). Neither has an app-facing read; everything else routes.

### Settlement streams (manifest-ledger v2.5.0)

From manifest-ledger v2.5.0 the chain settles billing per **stream**: one stream for each provider, tenant and denom, summing the rate of the ACTIVE leases the tenant holds with that provider in that denom. The SDK adds nothing to the two stream queries, so they are reached through `client.query` (they need ManifestJS 5):

```ts
const billing = client.query.liftedinit.billing.v1;

// What a tenant pays each provider. `streamsByProvider({ providerUuid })` is the provider's view.
const { streams, pagination } = await billing.streamsByTenant({ tenant });
for (const { providerUuid, denom, state } of streams) {
  // state.rate: per-second rate, state.leaseCount: ACTIVE leases in the stream,
  // state.lastSettledAt: accrual is settled up to this time,
  // state.exhaustedAt: set once the tenant's credit ran out for this stream.
}
```

Each response is one page: pass `pagination.nextKey` back as the next request's `pagination.key` until it is empty. A chain before v2.5.0 has no such query and rejects the call; as of 2026-12-08 every Manifest network runs v2.4.0, so plan for both. What changes for an app on v2.5.0:

- **A stream whose `exhaustedAt` is set is frozen.** The chain closes its leases over the next blocks, and a top-up made after the freeze does not save them: the new credit is not spent on the frozen stream. Warn from `creditEstimate` before the credit runs out; `stream_exhausted` is already too late.
- **Reads do not settle.** A stream whose tenant has run out of credit stays unfrozen, and its leases stay ACTIVE, until a transaction settles it (a withdrawal, an acknowledgement or a close).
- **`Lease.lastSettledAt` is never set**, and is optional in ManifestJS 5. With ManifestJS 4 a v2.5.0 lease read over RPC decoded it as the current time. Read `state.lastSettledAt` of the lease's stream instead.
- **`lease_auto_closed` is a block event** on v2.5.0, not a transaction event. Subscribe with `tm.event='NewBlockEvents'`.
- **A close pays out the stream.** `MsgCloseLease` settles the lease's stream, and a gas simulation that runs right after another settlement of that stream leaves the payout out (about 28,400 gas). The default gas multiplier of 1.5 covers it: a measured close used 162,634 of 214,037 gas. With `gasMultiplier` (`COSMOS_GAS_MULTIPLIER`) close to 1, a close can run out of gas, and it is not retried.

## Faucet

Funding a brand-new wallet's gas is a testnet/operator concern, so the faucet ops live on the dedicated `@manifest-network/manifest-sdk/faucet` subpath — deliberately **off the root barrel**, so a production app never picks them up by accident. It's browser-safe and carries `requestFaucet`, `requestFaucetCredit`, and `fetchFaucetStatus` (plus the `FaucetAccount` / `FaucetDripResult` / `FaucetStatusResponse` / `RequestFaucetResult` types) for an in-app top-up affordance:

```ts
import { requestFaucet, fetchFaucetStatus } from '@manifest-network/manifest-sdk/faucet';
```

## Browser quirks

- Don't import `@manifest-network/manifest-sdk/node` or `…/manifest-mcp-node` in a browser bundle — the SDK `/node` subpath is mapped so a browser bundler fails fast rather than pulling Node builtins. `/orchestration` can be bundled, but `deployApp(spec, callbacks, { dataDir })` and `loadChainDenomMap(path)` remain Node-only at call time.
- Many chain fields (heights, gas, supply) round-trip as `bigint`, which `JSON.stringify` rejects — supply a small replacer that coerces `bigint` to a string when serializing chain responses.
- The browser blocks cross-origin `fetch` by default — run a CORS proxy in dev or push provider calls server-side, and pass your CORS-aware `fetch` to the client so URL validation stays intact.

## Stable vs internal exports

The SDK barrel and its documented subpaths are the public, semver-versioned surface. Don't reach into `dist/` deep paths or the underlying `manifest-mcp-*` packages' internals — if something you need isn't re-exported, [open an issue](https://github.com/manifest-network/manifest-mcp-mono/issues).
