import { CosmosClientManager } from './client.js';
import { createValidatedConfig } from './config.js';
import type { EventTransport, QueryCtx } from './ctx.js';
import type { Logger, LogLevel } from './logger.js';
import { noopLogger } from './logger.js';
import type { CallOptions } from './options.js';
import { createSignerAdapter } from './signer.js';
import { listSkuCandidates, resolveSku } from './sku-resolution.js';
// VALUE imports (used both for typeof in the interface and for runtime binding). READS ONLY — never
// import a tx fn here, so a reads-only browser bundle importing createManifestReadClient stays tx-free.
import { getBalance } from './tools/getBalance.js';
import {
  getBillingParams,
  getLease,
  getLeaseByCustomDomain,
  getLeasesByTenant,
  getProviders,
  getSKUs,
  getWithdrawableAmount,
} from './tools/reads.js';
import type { ManifestMCPConfig, WalletProvider } from './types.js';
import { ManifestMCPError, ManifestMCPErrorCode } from './types.js';

/**
 * Strip the leading ctx parameter: a free fn `(ctx, ...rest) => R` becomes the bound method
 * `(...rest) => R`. Keeps the bound-method interface signatures DERIVED from (never drifting from)
 * the free fns — including getBalance's inferred return.
 */
export type BoundFn<F> = F extends (
  ctx: infer _C,
  ...rest: infer R
) => infer Ret
  ? (...rest: R) => Ret
  : never;

/** The trailing (post-ctx) parameter tuple of a free fn — the value-level companion of BoundFn,
 *  used to type the bound-method closures. Exported so client-full.ts single-sources it (N7). */
export type TailOf<F> = F extends (ctx: infer _C, ...rest: infer R) => unknown
  ? R
  : never;

/** Shared factory inputs. `skuSpecs`/`events`/`logLevel` are accepted but NOT threaded in 4b (see plan OI-BETA). */
interface BaseClientOptions {
  config: ManifestMCPConfig;
  /**
   * Provider HTTP transport, injected at the edge (node: guarded-undici; browser: providerFetch).
   * When omitted, defaults to a provenance-tagged wrapper around the captured `globalThis.fetch`.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Transport for query identity checks: REST node-info when restUrl is configured, otherwise RPC
   * status. Defaults to the captured platform fetch. Kept separate from provider HTTP because
   * operator-configured chain endpoints may use localhost/private networks. Generated LCD queries
   * still use Axios, and RPC connections use CosmJS; this option does not configure either transport.
   */
  chainIdentityFetch?: typeof globalThis.fetch;
  /**
   * Per-client logging sink; defaults to the silent `noopLogger`. Manager initialization
   * diagnostics are shared by compatible clients/servers: the last sink other than the exact
   * exported noopLogger instance wins (custom silent sinks are assignments),
   * and disposing a holder does not restore its predecessor. Use distinct wallet-provider
   * adapters when initialization diagnostics need independent sinks.
   */
  logger?: Logger;
  /** @beta — carried for the later SDK-side level gate; the gate is NOT built in 4b. */
  logLevel?: LogLevel;
  /** @beta — §5.5 placeholder; not a real core type yet, not threaded in 4b. */
  skuSpecs?: unknown;
  /**
   * @beta — injected WebSocket transport for `ctx.events` (ENG-315). When provided, push-based surfaces
   * (waitForLeaseStatus) transparently upgrade poll→WS. Node: `createNodeEventTransport` from
   * `@manifest-network/manifest-mcp-core/events-node` (auto-injected by `createFredClientNode`).
   */
  events?: EventTransport;
}

/** @public — inputs to {@link createManifestClient} (full/signing). A `walletProvider` is REQUIRED. */
export interface FullClientOptions extends BaseClientOptions {
  walletProvider: WalletProvider;
}

/** @public — inputs to {@link createManifestReadClient} (query-only). No `walletProvider`. */
export type ReadClientOptions = BaseClientOptions;

/**
 * Global-registry brand for the fetch wrapper core creates only when a client factory's `fetch`
 * option is omitted. `Symbol.for` makes the provenance check survive duplicate physical copies of
 * core (the same dual-package hazard handled by the public error brands).
 */
const CLIENT_DEFAULT_FETCH_BRAND = Symbol.for(
  '@manifest-network/manifest-mcp-core/client-default-fetch',
);

/**
 * Does this function carry core's stable "factory defaulted the fetch" provenance?
 *
 * This is intentionally not a guardedness detector: an explicitly injected function may be guarded,
 * unguarded, bound or wrapped, and core cannot infer which. Fred uses the distinction only to warn
 * for an *omitted* client option after the factory has materialized it into the required ctx slot.
 */
export function isClientDefaultFetch(
  fetchFn: typeof globalThis.fetch | null | undefined,
): boolean {
  return (
    typeof fetchFn === 'function' &&
    Reflect.get(fetchFn, CLIENT_DEFAULT_FETCH_BRAND) === true
  );
}

/** Capture the current platform fetch while preserving the fact that the option was omitted. */
function createClientDefaultFetch(): typeof globalThis.fetch {
  const platformFetch = globalThis.fetch;
  const defaultFetch: typeof globalThis.fetch = (input, init) =>
    platformFetch.call(globalThis, input, init);
  Object.defineProperty(defaultFetch, CLIENT_DEFAULT_FETCH_BRAND, {
    value: true,
  });
  return defaultFetch;
}

/**
 * A `WalletProvider` for query-only clients. `getInstance` requires a wallet even in query-only mode, but
 * queries never sign — so this stub is stored and never invoked. Every signing accessor REJECTS with
 * `INVALID_CONFIG` (a rejected promise, NOT a sync throw — the methods are `Promise`-returning, so a
 * consumer's `await wallet.getSigner()` must see a rejection) as a hard backstop. `signArbitrary` is
 * included (optional on `WalletProvider`) so the stub fails closed there too.
 */
function queryOnlyWalletStub(): WalletProvider {
  const fail = (): Promise<never> =>
    Promise.reject(
      new ManifestMCPError(
        ManifestMCPErrorCode.INVALID_CONFIG,
        'This client was created in query-only mode (createManifestReadClient) and cannot sign or broadcast. Use createManifestClient with a walletProvider for transactions.',
      ),
    );
  return { getAddress: fail, getSigner: fail, signArbitrary: fail };
}

/**
 * Shared ctx builder. Returns the base `ManifestReadClient` (ctx fields + `dispose`); the full factory
 * up-casts to `ManifestClient` (sound — `withSigner=true` ⇒ a defined signer). The manager owns a
 * frozen configuration snapshot and wallet reference; a read client cannot replace a signing wallet.
 */
export async function buildClient(
  opts: BaseClientOptions,
  walletProvider: WalletProvider,
  withSigner: boolean,
): Promise<ManifestReadClient> {
  const config = createValidatedConfig(opts.config); // throws INVALID_CONFIG before any instance is keyed
  const chain = CosmosClientManager.getInstance(
    config,
    walletProvider,
    opts.chainIdentityFetch,
  ); // ONCE; acquires one refCount
  try {
    const signer = withSigner
      ? createSignerAdapter(walletProvider, config.addressPrefix) // config.addressPrefix defaulted in createConfig
      : undefined;
    // NEUTRAL fetch resolution — never import the node-only guarded fetch (ENG-281 browser-bundle
    // hazard). The node/fred edge injects the guarded fetch via opts.fetch. When omitted, wrap the
    // captured platform global with stable provenance: Fred must distinguish this default from an
    // explicit injection after the required ctx.fetch slot has materialized both as a function.
    const fetch = opts.fetch ?? createClientDefaultFetch();
    const logger = opts.logger ?? noopLogger;
    chain.setLogger(logger); // configure shared manager diagnostics when a non-default sink is supplied
    // Await the query client ONCE so ctx.query is concrete (the await-once-then-read Cosmos idiom).
    const query = await chain.getQueryClient();

    // dispose: balance the single getInstance refCount; idempotent so a double-dispose is safe.
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      chain.disconnect();
    };

    // In query-only mode OMIT the signer key entirely (so `'signer' in client` is false — the runtime
    // matches the read type) rather than carrying `signer: undefined`. 4d binds the read/tx action
    // methods over this ctx; 4b returns the ctx + dispose shell. Structurally a ManifestReadClient; the
    // full factory up-casts to ManifestClient.
    // OMIT `events` when absent (so `'events' in client` is false — poll fallback), mirroring the
    // signer-omit pattern. When injected (node: createNodeEventTransport; browser: a native-WS transport)
    // push-based surfaces (waitForLeaseStatus) transparently upgrade from polling to a WebSocket.
    const base = {
      chain,
      query,
      fetch,
      logger,
      dispose,
      ...(opts.events ? { events: opts.events } : {}),
    };
    const ctxShell = signer ? { ...base, signer } : base;
    // Bind the read methods as per-instance arrow-closures over the FINAL object (it IS the ctx).
    // The bound methods close over `client`; `dispose` closes over the buildClient-local `disposed`
    // flag — both end up on the single returned object (no soundness issue, N9).
    const client = ctxShell as ManifestReadClient;
    Object.assign(client, {
      getBalance: (address: string, opts?: CallOptions) =>
        getBalance(client, address, opts),
      resolveSku: (...a: TailOf<typeof resolveSku>) => resolveSku(client, ...a),
      listSkuCandidates: (...a: TailOf<typeof listSkuCandidates>) =>
        listSkuCandidates(client, ...a),
      getLeasesByTenant: (...a: TailOf<typeof getLeasesByTenant>) =>
        getLeasesByTenant(client, ...a),
      getLease: (...a: TailOf<typeof getLease>) => getLease(client, ...a),
      getLeaseByCustomDomain: (...a: TailOf<typeof getLeaseByCustomDomain>) =>
        getLeaseByCustomDomain(client, ...a),
      getSKUs: (...a: TailOf<typeof getSKUs>) => getSKUs(client, ...a),
      getProviders: (...a: TailOf<typeof getProviders>) =>
        getProviders(client, ...a),
      getBillingParams: (...a: TailOf<typeof getBillingParams>) =>
        getBillingParams(client, ...a),
      getWithdrawableAmount: (...a: TailOf<typeof getWithdrawableAmount>) =>
        getWithdrawableAmount(client, ...a),
    });
    return client;
  } catch (err) {
    // getQueryClient (or signer construction) failed AFTER getInstance acquired the refCount, and the
    // caller never received a `dispose()` handle. Release the acquire once so a construction failure does
    // not leak a phantom holder (OI-DISPOSE failure path), then re-throw.
    chain.disconnect();
    throw err;
  }
}

/**
 * @public — construct a query-only {@link ManifestReadClient} (no signer; reads/queries only).
 *
 * @remarks
 * Each client owns its wallet and an immutable configuration snapshot. Compatible holders using
 * the same wallet, configuration, and chain-identity fetch references share cached transports; read and signing
 * clients may safely use the same endpoints. REST node-info or RPC status must match
 * `config.chainId` before queries are exposed. Always `dispose()` each client to release its reference.
 */
export async function createManifestReadClient(
  opts: ReadClientOptions,
): Promise<ManifestReadClient> {
  return buildClient(opts, queryOnlyWalletStub(), false);
}

/**
 * @public — query-only bound client. EXTENDS `QueryCtx`, so NO `signer`/tx/subscribe at the TYPE level
 * (the viem Public Client invariant; cosmjs `StargateClient`). The bound READ action methods are added
 * in Plan 4c/4d; 4b declares only the ctx extension + lifecycle. `client.query`/`client.chain` are honest
 * Telescope/cosmjs drop-downs.
 */
export interface ManifestReadClient extends QueryCtx {
  /**
   * Release this client's share of the underlying keyed `CosmosClientManager` (balances the single
   * `getInstance` refCount the factory acquired). Idempotent. Implemented in 4b; the manager tears the
   * shared clients down only once the last holder disposes.
   */
  dispose(): void;
  getBalance: BoundFn<typeof getBalance>;
  resolveSku: BoundFn<typeof resolveSku>;
  listSkuCandidates: BoundFn<typeof listSkuCandidates>;
  getLeasesByTenant: BoundFn<typeof getLeasesByTenant>;
  getLease: BoundFn<typeof getLease>;
  getLeaseByCustomDomain: BoundFn<typeof getLeaseByCustomDomain>;
  getSKUs: BoundFn<typeof getSKUs>;
  getProviders: BoundFn<typeof getProviders>;
  getBillingParams: BoundFn<typeof getBillingParams>;
  /**
   * @deprecated manifest-ledger v2.5.0 settles billing per stream, so a lease has
   * no withdrawable amount of its own and this rejects with `UNSUPPORTED_QUERY`
   * there. Use `client.query.liftedinit.billing.v1.providerWithdrawable`, which
   * answers on every chain version. To be removed in a later breaking release.
   */
  getWithdrawableAmount: BoundFn<typeof getWithdrawableAmount>;
}
