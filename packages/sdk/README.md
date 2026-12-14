# @manifest-network/manifest-sdk

The app-building SDK for [Manifest Network](https://www.manifestai.com/) + the Fred deployment platform. Build a full application — query the chain, deploy and manage containerized apps, claim custom domains, batch transactions, watch live status — by composing **only** this package and [`manifestjs`](https://www.npmjs.com/package/@manifest-network/manifestjs). It aggregates `@manifest-network/manifest-mcp-core`, `@manifest-network/manifest-mcp-fred`, and `@manifest-network/manifest-agent-core` behind one typed surface.

```bash
npm install @manifest-network/manifest-sdk @manifest-network/manifestjs
```

## Upgrading to 0.26

The SDK supports Fred 0.15.0 and continues to work with 0.14.3. Remove
`fredCompatibility` from client and call options. Restart and update always
send an idempotency key. Keep the returned `idempotency_key` with the exact
command for any deliberate retry.

Install ManifestJS 5 alongside the SDK for either ledger version. Use
`client.query.liftedinit.billing.v1.providerWithdrawable` on both and sum
the amounts across all pages.

| manifest-ledger | Settlement | Reading settlement time |
| --- | --- | --- |
| 2.4.0 | Per lease | `lease.lastSettledAt` |
| 2.5.0 | Per provider, tenant and denom | `state.lastSettledAt` from `streamsByProvider` or `streamsByTenant` |

`Lease.lastSettledAt` is now optional. On 2.5.0 the deprecated
`getWithdrawableAmount` rejects with `UNSUPPORTED_QUERY`. See the
[stream query examples](../../docs/library-usage.md#settlement-streams-manifest-ledger-v250).

## Quickstart

Create a client, then call its methods. `createFredClient` returns a fully-wired client — chain reads/writes **plus** the Fred provider operations — with the ports threaded for you.

```ts
import {
  createConfig,
  createFredClient,
  MnemonicWalletProvider,
} from '@manifest-network/manifest-sdk';

const config = createConfig({
  chainId: 'manifest-1',
  rpcUrl: 'https://rpc.manifest.example/',
  gasPrice: '0.01umfx',
});

// A funded Manifest wallet. NEVER hard-code a real mnemonic — load it from your env/secret store.
const walletProvider = new MnemonicWalletProvider(config, process.env.MANIFEST_MNEMONIC!);

const client = await createFredClient({ config, walletProvider });

try {
  // Read — browse the provider catalog (no signing)
  const catalog = await client.browseCatalog();

  // Deploy — one bound call: create the lease, upload the manifest, wait until ready
  const { lease_uuid, provider_url } = await client.deployApp({
    image: 'nginxinc/nginx-unprivileged:alpine',
    port: 8080,
    size: 'docker-micro',
  });

  // Read it back
  const lease = await client.getLease(lease_uuid);
} finally {
  // Always dispose — clients with the same config share (and mutate) one underlying
  // connection; don't hold two against one config key at once (see the cookbook).
  client.dispose();
}
```

> **Prerequisites.** Deploying broadcasts on-chain transactions and takes a paid lease, so the wallet above must be **funded** with gas (and billing credit — see the [cookbook](../../docs/library-usage.md)). For a read-only app, use `createManifestReadClient(...)`, which needs no wallet.

For a stack, ports use `"port/protocol"` keys. `host_port` must be omitted
(or `0`) because Fred assigns it dynamically; `ingress: true` selects at most
one TCP port for public routing. The same `PortConfig` type is exported from
`/deploy`, `/catalog`, and `/orchestration` so each scoped input is self-contained:

```ts
import type { PortConfig } from '@manifest-network/manifest-sdk/deploy';

const publicHttp: PortConfig = { ingress: true };
await client.deployApp({
  size: 'docker-micro',
  services: {
    web: {
      image: 'nginxinc/nginx-unprivileged:alpine',
      ports: { '8080/tcp': publicHttp },
    },
  },
});
```

**In the browser** (the reference consumer, [Barney](../../docs/library-usage.md), is a web app), supply a `WalletProvider` that wraps your wallet adapter instead of `MnemonicWalletProvider`:

```ts
// cosmos-kit / Keplr / Leap — wrap the offline signer in the WalletProvider port
const walletProvider: WalletProvider = {
  getAddress: async () => address,
  getSigner: async () => getOfflineSigner(),
  signArbitrary, // from useChain() — needed for provider (ADR-036) auth
};
```

## The typed app face

The SDK is the **single typed library face** for building on Manifest. You reach for two complementary shapes, both fully typed:

- **The bound client** (`createFredClient` / `createManifestClient` / `createManifestReadClient`) — the everyday surface. Methods like `client.deployApp(...)`, `client.getSKUs(...)`, `client.executeTx(...)` close over the ports for you.
- **Scoped free functions** on subpaths (`/reads`, `/catalog`, `/deploy`, and `/orchestration`) — `fn(ctx, input)` building blocks for when you want to compose or tree-shake a single capability without the whole client.

> The stringly, JSON-shaped `cosmos_query` / `cosmos_tx` tools you may have seen are the **MCP-server** face — they live in the separate `@manifest-network/manifest-mcp-{chain,lease,fred}` packages for LLM/agent hosts and are **not** part of this SDK. For a low-level on-chain escape hatch *from the SDK*, use `executeTx` (multi-message atomic tx, from `/deploy`) or drop down to `CosmosClientManager` (re-exported from the root); the typed `cosmosQuery` / `cosmosTx` primitives behind those tools are on `…/chain` as raw query/tx escape hatches.

For a **read** the SDK doesn't wrap, you don't need a second manifestjs client — the read client exposes manifestjs's own typed query tree at **`client.query`** (responses are decoded typed objects with numeric enums, not LCD strings; note it bypasses the rate limiter, so prefer a typed read where one exists). Use it for 1:1 passthroughs like `client.query.liftedinit.billing.v1.creditAddress({ tenant })` or `client.query.cosmos.bank.v1beta1.balance({ address, denom })`. See the [cookbook](../../docs/library-usage.md#raw-manifestjs-queries--clientquery).

## Parse at the edges

Domain values are branded types (`Address`, `LeaseUuid`, `ProviderUuid`, `SkuUuid`, `Fqdn`). Parse **untrusted** input at the boundary with the throwing `parse*` constructors; values the SDK already returns are branded, so you never re-cast them.

```ts
import { parseFqdn } from '@manifest-network/manifest-sdk';

// `userDomain` came from a form / CLI arg — validate it before it crosses the boundary
await client.setItemCustomDomain({
  leaseUuid: lease_uuid,                 // already a LeaseUuid (from deployApp) — no cast
  customDomain: parseFqdn(userDomain),   // throws INVALID_ARGUMENT on a bad FQDN
  serviceName: 'web',
});
```

## Typed errors

Most failures throw `ManifestMCPError` (with a `code` from `ManifestMCPErrorCode`); the exception is provider HTTP failures, which throw a separate `ProviderApiError` that carries `status`, **not** a `code`. Both error shapes carry typed detail — prefer the exported guards over `instanceof` (unreliable across duplicate package copies):

- **`isSkuAmbiguousError(err)`** narrows `err.details` to `{ reason: 'AMBIGUOUS_SKU_NAME', size, candidates }` when a SKU name matched more than one active SKU — render a picker from `candidates`.
- **`ProviderApiError.isProviderApiError(err)`** is a dual-package-safe brand guard for provider HTTP errors (exposes `err.status`).

The `/orchestration` deploy flow has a deliberate completed-recovery error contract. An accepted `retry_set_domain` returns the normal `DeployResult`; completed `salvage_without_domain`, `cancel_lease`, and `close_lease` choices end the original invocation with non-retryable `OPERATION_CANCELLED`, `details.lease_uuid`, and the selected `details.recovery_outcome`. Terminal choices also carry the authoritative `details.stop_outcome` and `details.lease_state`. `details.transaction_hash` is present exactly when `stop_outcome` is `stopped` or `cancelled`, and absent for `already_inactive`. Failed-attempt evidence, when supplied, is retained separately in `details.reconciliation`. Salvage leaves the live lease in place and billing, so do not automatically clean it up or redeploy.

For `manageDomain` set/clear and `closeLease`, a post-mutation verification failure retains the actual mutation receipt in fresh error details: `lease_uuid`, transaction hash/confirmation/code when supplied, and domain or stop outcome context. A transaction receipt adds `sent: true`, making the error terminal to `withRetry` even if the verification cause is transient. An `already_inactive` close retains any failed-attempt evidence in `details.reconciliation`; it adds `sent: true` only when that snapshot records submission. Reconcile the transaction and lease state before another mutation. Read-only lookup is unchanged, and normal retry classification still applies when there is no submission evidence. The original verification error remains in a non-enumerable cause chain.

SDK-created clients snapshot the signed bytes and compare their local SHA-256 transaction hash with the native CheckTx response. After native acceptance, a returned hash of the wrong length or value rejects before any transaction lookup, retaining the local hash. Blocking inclusion timeouts and lookup failures preserve `details.sent: true`, this `details.transactionHash`, and the original failure through a non-enumerable cause chain. `cosmosTx` and `executeTx` retain their operation context. These failures remain non-retryable `TX_FAILED`; a structured cancellation thrown by a custom lookup keeps `OPERATION_CANCELLED`. No transaction confirmation, code or height is inferred. An exception's claimed `txId` supplies no evidence. Errors before observed acceptance (including undecodable CheckTx responses), custom broadcast implementations and SYNC-only calls keep their existing behavior.

Actual caller cancellation remains prompt and preserves `details.reason` and conservative `details.sent` reporting. On the supported native `signAndBroadcast`/broadcast path, it includes the local `details.transactionHash` only if this operation already observed acceptance. It neither waits for acceptance nor changes the error after later observations. Custom `signAndBroadcast` or broadcast implementations, SYNC-only calls and opaque compatibility callbacks gain no cancellation hash. Missing hash information does not mean the transaction was unsent; reconcile before retrying when `sent: true`.

`stopApp` from `/deploy` and the bound `client.stopApp` can return `already_inactive` after a failed blocking attempt whose re-query observes a terminal lease. That result now carries an optional frozen `reconciliation` snapshot (`StopAppReconciliation`, exported as a type from the SDK root, `/deploy`, and `/orchestration`). Its non-enumerable `error` retains the original caught value; optional `errorCode`, `sent`, `transactionHash`, `transactionCode`, `transactionHeight` and `transactionConfirmed` describe only evidence from that attempt. Generic `code`/`height`/`confirmed` details are promoted to the last three fields only alongside explicit `sent: true`; a validated qualified hash can survive independently and does not establish inclusion. The failed transaction's metadata does not turn the observed terminal state into a successful transaction receipt. A terminal pre-query has no `reconciliation`, and cancellation/nonblocking failures do not enter this reconciliation path. Neither a terminal state nor missing diagnostics establishes whether a transaction was submitted. A failed PENDING cancellation whose re-query observes ACTIVE still rejects with `TX_FAILED`, retaining the snapshot under `details.reconciliation`, the known `lease_uuid`, and an outer `sent: true` only when established. Both `cosmosTx` and `executeTx` mark actual failed DeliverTx responses as sent and confirmed.

`closeLease` from `/orchestration` also forwards the same optional snapshot on verified-terminal success as `CloseLeaseResult.reconciliation` and to `onComplete`. It is absent after an ordinary stopped/cancelled receipt or terminal pre-query no-op. `close_lease_orchestrated` exposes its machine fields in structured content; the original error stays non-enumerable and out of JSON.

See the [cookbook](../../docs/library-usage.md#errors) for exact detail fields and retry examples.

## Node consumers: keep the SSRF guard on

Provider URLs come from on-chain SKU records, so provider HTTP on **Node** should run through an SSRF-guarded `fetch` — it blocks requests to internal hosts *before they're sent*. The base `createFredClient` does **not** guard *at connect time* by default (it can't — the barrel stays browser-safe), so on Node it emits a one-time warning.

Independently of that connect-time guard, provider-URL **string** validation is always on and works in the browser too: `validateProviderUrl` default-denies a provider `apiUrl` that is a literal private/internal/loopback/metadata IP (ENG-490). Use the exported `isUrlSsrfSafe` for URLs you validate yourself — notably a provider **WebSocket** URL (`wss://…`) in the **browser**, where the native `WebSocket` has no connect-time guard. (On **Node**, `createFredClientNode` now runs the live-status WebSocket through an SSRF-guarded `ws` transport as well — see `createNodeEventTransport`.) The string layer fails open on DNS *hostnames* (only the Node connect guard / the browser's Private Network Access can catch a hostname that resolves internally), so it is defense-in-depth, not a rebinding-proof guard. Use **`createFredClientNode`** from the `/node` subpath, which is SSRF-safe by default:

```ts
import { createFredClientNode } from '@manifest-network/manifest-sdk/node';

const client = await createFredClientNode({ config, walletProvider }); // provider HTTP is guarded
```

Explicitly injecting any `fetch` opts **out** of the automatic guard and its missing-guard warning. A plain `globalThis.fetch` remains unguarded, so pass it only as a deliberate opt-out; wrap `createGuardedFetch()` from `/node` if you need to compose behavior. (Browsers don't need this: same-origin/CORS limits reading a cross-origin *response*, so the request-level guard is a Node concern. The `MANIFEST_FRED_FETCH_GUARDED` env knob is MCP-server-only; the library escape hatch is `opts.fetch`.)

## Subpath map

The root barrel carries the client factories, branded types (`parse*` / `as*`), the ports, the error vocabulary, retry helpers (`withRetry` / `isRetryableError`), and config; domain-operation functions live on scoped, tree-shakable subpaths. Import retry helpers from the SDK so they share its pinned core dependency with the error producers. Exceptions encountered while inspecting an error or its standard `.cause` chain make classification return false; `withRetry` preserves the original rejection without another attempt or `onRetry`. Grouped errors are not traversed. See the [faucet-status retry example and custom-error boundary](../../docs/library-usage.md#errors) for details, per-attempt deadlines and overall cancellation.

| Import | What's there |
|--------|--------------|
| `@manifest-network/manifest-sdk` | Client factories (`createFredClient`, `createManifestClient`, `createManifestReadClient`), brands + `parse*`/`as*`, ports (`WalletProvider`, `Signer` adapters), the error vocabulary (`ManifestMCPError`/`ManifestMCPErrorCode` + the typed guards `ProviderApiError`/`isSkuAmbiguousError`), retry helpers (`withRetry`/`isRetryableError`), `createConfig`, and the wholesale type surface (barrel `createFredClient` is unguarded on Node — prefer `createFredClientNode` from `/node`) |
| `…/reads` | Branded read fns: `getBalance`, `getLease`, `getLeasesByTenant`, `getSKUs`, `getProviders`, `getLeaseByCustomDomain`, `getBillingParams`, `getWithdrawableAmount` (deprecated: manifest-ledger v2.5.0 settles per stream and no longer answers it; use `client.query…providerWithdrawable`; per-stream state is at `client.query…streamsByProvider` / `streamsByTenant`) |
| `…/catalog` | `browseCatalog`, `resolveSku`, `listSkuCandidates`, `checkDeploymentReadiness`, `buildManifestPreview`, plus its preview input types and `PortConfig` |
| `…/deploy` | `deployApp`, `restartApp`, `updateApp`, `restoreApp` / `restoreLease` (recover a CLOSED, EXPIRED or REJECTED lease with retained data onto a fresh one), `getAppLogs`, `appStatus`, `waitForAppReady`, `waitForLeaseStatus`, `isLeaseFailureTerminal`, `executeTx`, `fundCredits`, `setItemCustomDomain`, `stopApp`, `LeaseState`, `validateProviderUrl` + `isUrlSsrfSafe` (SSRF-classify a provider URL / WebSocket URL), manifest builders, ADR-036 auth helpers + the deploy-family types (`BuildManifestOptions`, `PortConfig`, `DeployResult`, `ManifestDeploySpec`, `RestoreResult`, `FredLeaseItem`, `TxCallOptions`) |
| `…/orchestration` | Optional plan/confirm/recover flows: `deployApp`, `manageDomain`, `closeLease`, `troubleshootDeployment` (callback-driven), plus `loadChainDenomMap` and the complete `ServiceConfig` / `PortConfig` input types. The subpath is browser-bundleable; two opt-in operations require Node when called: `deployApp(spec, callbacks, { dataDir })` for manifest persistence and `loadChainDenomMap(path)` for filesystem-backed chain data |
| `…/chain` | Generic tier-2 chain escape hatches (from **core**, not the `manifest-mcp-chain` server): `cosmosQuery`, `cosmosTx` — the raw query/tx primitives behind the `cosmos_query`/`cosmos_tx` tools |
| `…/faucet` | Testnet faucet ops (browser-safe): `requestFaucet`, `requestFaucetCredit`, `fetchFaucetStatus` (+ `FaucetAccount`/`FaucetDripResult`/`FaucetStatusResponse`/`RequestFaucetResult`). Testnet/operator concern — deliberately off the root barrel |
| `…/node` | Node-only: `createFredClientNode` (SSRF-safe fred client), `createNodeEventTransport` (SSRF-guarded `ws` transport for the live-status WebSocket — see the note above), `createGuardedFetch`, `isBlocked` |

## Full worked example

[`examples/sdk-acceptance`](../../examples/sdk-acceptance) is a runnable, compose-only flow — deploy (single + stack), query, custom domain, atomic batch, live-status poll, stop — built from only this SDK + `manifestjs`, exercised end-to-end against a live chain and bundled for the browser.

## Going further

- **[SDK cookbook](../../docs/library-usage.md)** — wallets, the three client factories, reads/txs, the deploy lifecycle, live status, error handling, and the low-level escape hatch.
- **[CHANGELOG](../../CHANGELOG.md)**
- **[Architecture](../../ARCHITECTURE.md)**

## License

MIT
