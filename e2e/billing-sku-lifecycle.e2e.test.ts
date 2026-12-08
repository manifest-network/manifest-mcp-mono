import { LeaseState } from '@manifest-network/manifest-mcp-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PWR_DENOM } from './helpers/devnet-constants.js';
import { MCPTestClient, parseToolErrorCode } from './helpers/mcp-client.js';
import { settlement } from './helpers/stack.js';

/**
 * End-to-end coverage for every billing/sku tx subcommand routed through
 * cosmos_tx, exercising both the provider and tenant paths from a single
 * signing key.
 *
 * Setup: init_chain.sh now seeds ADDR2 (the test wallet, MNEMO2) into
 * `sku.params.allowed_list` and `billing.params.allowed_list`, so the
 * test wallet can register itself as a provider. The test then *attempts*
 * to self-acknowledge its own leases; if the chain rejects this (e.g. a
 * future keeper version forbids tenant=provider), the close-lease and
 * withdraw flows are reported as skipped while flows B (reject) and C
 * (cancel) remain valid as standalone routing-coverage tests.
 * ADDR1's provider (registered by init_billing.sh) is left untouched —
 * the lifecycle test continues to use it for deploy_app.
 *
 * Order of operations (chain state must match for each step):
 *   1. SKU side: create-provider, update-provider, create-sku, update-sku
 *   2. Tenant funds a credit account (so leases have something to drain)
 *   3. Billing flow A — full lifecycle: create-lease → acknowledge-lease
 *      → withdraw → close-lease. The flow follows the chain's settlement
 *      model (helpers/stack.ts). Per stream (manifest-ledger v2.5.0, one
 *      stream per provider, tenant and denom): it reads the lease's stream,
 *      pins the answer the chain gives the retired per-lease withdrawable
 *      query over RPC and REST, and withdraws by provider. Per lease
 *      (v2.4.0, what the networks run): it reads the lease's withdrawable
 *      amount over RPC and REST and withdraws by lease UUID.
 *   4. Billing flow B — rejection: create-lease → reject-lease
 *   5. Billing flow C — cancellation: create-lease → cancel-lease
 *   6. SKU cleanup: deactivate-sku, deactivate-provider
 *
 * `update-params` for both modules is governance-only (POA admin via
 * group proposal) and remains out of scope here.
 * `create-lease-for-tenant` is admin-gated by billing.params.allowed_list,
 * which init_chain.sh seeds with the test wallet (so create-provider can
 * self-register). The probe at the end of the file exercises this path
 * as a positive case and cancels the resulting lease to avoid leaking
 * state into the deactivate-sku test that follows.
 *
 * Re-runnability: this file assumes a fresh chain state (the suite-wide
 * convention — `docker compose -f e2e/docker-compose.yml down -v` between
 * runs). `sku create-provider` is keyed by address and can only be run
 * once per address per chain, so a re-run against a persistent devnet
 * would fail at provider registration. Other create-* tests in the
 * suite (groups, leases, wasm code IDs) follow the same convention.
 * Mutations that *can* be made re-runnable use a timestamp suffix —
 * see `SKU_NAME` below.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const perStream = settlement === 'stream';

/** LCD of the devnet chain, for the REST legs of the per-stream checks. */
const REST_URL = 'http://localhost:1317';

/** One stream as `cosmos_query billing streams-by-*` returns it. */
interface StreamJson {
  providerUuid: string;
  tenant: string;
  denom: string;
  state: {
    rate: string;
    lastSettledAt: string;
    leaseCount: string;
    remainder: string;
    arrears: string;
  };
}

describe('Billing/SKU lifecycle', () => {
  const client = new MCPTestClient();
  // Query-only (REST/LCD) twin of `client`: the same reads through the LCD
  // adapter.
  const restClient = new MCPTestClient();

  // Unique SKU name per run — matches the convention used in chain-tools
  // (`e2e${Date.now()}` subdenoms) and chain-routing (`routing${Date.now()}`).
  // SKU names are unique-per-provider on chain; suffixing with a timestamp
  // makes the test re-runnable against accumulated state without collisions.
  // The provider itself is keyed by address and can't be timestamp-suffixed —
  // see the file preamble for the standing fresh-chain-state convention.
  const SKU_NAME = `bsl-cpu-${Date.now()}`;

  let testAddress: string;
  let providerUuid: string;
  let skuUuid: string;
  let activeLeaseUuid: string;
  let rejectableLeaseUuid: string;
  let cancellableLeaseUuid: string;

  // Track whether each flow's setup succeeded so dependent tests can skip
  // gracefully if (e.g.) self-acknowledgement turns out not to be allowed.
  let selfAckOk = true;

  beforeAll(async () => {
    await client.connect({ serverEntry: 'packages/node/dist/chain.js' });
    await restClient.connect({
      serverEntry: 'packages/node/dist/chain.js',
      restUrl: REST_URL,
      disableRpc: true,
    });
    const acct = await client.callTool<{ address: string }>('get_account_info');
    testAddress = acct.address;
  });

  afterAll(async () => {
    await restClient.close();
    await client.close();
  });

  // ==========================================================================
  // 1. SKU side — provider + SKU registration
  // ==========================================================================
  it('tx: sku create-provider self-registers the test wallet', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'sku',
      subcommand: 'create-provider',
      // [address, payout-address, api-url]
      args: [testAddress, testAddress, 'https://test-wallet-provider.invalid'],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const lookup = await client.callTool<{
      result: { providers: Array<{ uuid: string; address: string }> };
    }>('cosmos_query', {
      module: 'sku',
      subcommand: 'provider-by-address',
      args: [testAddress],
    });
    const found = lookup.result.providers.find(
      (p) => p.address === testAddress,
    );
    expect(found).toBeDefined();
    providerUuid = found!.uuid;
  });

  it('tx: sku update-provider changes the api-url', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'sku',
      subcommand: 'update-provider',
      args: [
        providerUuid,
        testAddress,
        testAddress,
        'https://test-wallet-provider-v2.invalid',
      ],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const info = await client.callTool<{
      result: { provider: { apiUrl: string } };
    }>('cosmos_query', {
      module: 'sku',
      subcommand: 'provider',
      args: [providerUuid],
    });
    expect(info.result.provider.apiUrl).toBe(
      'https://test-wallet-provider-v2.invalid',
    );
  });

  it('tx: sku create-sku creates a per-hour SKU under the new provider', async () => {
    // Price 3,600 upwr per hour = 1 upwr/sec, divisible by 3600 (per-second
    // rate must be a non-zero integer per init_billing.sh:67 conventions).
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'sku',
      subcommand: 'create-sku',
      // [provider-uuid, name, unit, base-price]
      args: [providerUuid, SKU_NAME, 'per-hour', `3600${PWR_DENOM}`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const lookup = await client.callTool<{
      result: {
        skus: Array<{ uuid: string; name: string; providerUuid: string }>;
      };
    }>('cosmos_query', {
      module: 'sku',
      subcommand: 'skus-by-provider',
      args: [providerUuid],
    });
    const found = lookup.result.skus.find((s) => s.name === SKU_NAME);
    expect(found).toBeDefined();
    skuUuid = found!.uuid;
  });

  it('tx: sku update-sku doubles the base price', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'sku',
      subcommand: 'update-sku',
      // [sku-uuid, provider-uuid, name, unit, base-price]
      args: [skuUuid, providerUuid, SKU_NAME, 'per-hour', `7200${PWR_DENOM}`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const info = await client.callTool<{
      result: { sku: { basePrice: { amount: string } } };
    }>('cosmos_query', {
      module: 'sku',
      subcommand: 'sku',
      args: [skuUuid],
    });
    expect(info.result.sku.basePrice.amount).toBe('7200');
  });

  // ==========================================================================
  // 2. Fund credits so leases have something to drain
  // ==========================================================================
  it('tx: billing fund-credit seeds the tenant credit account', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'fund-credit',
      args: [testAddress, `100000000${PWR_DENOM}`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });

  // ==========================================================================
  // 3. Billing flow A — create → acknowledge → withdraw → close
  // ==========================================================================
  it('tx: billing create-lease (flow A) — tenant creates against own provider/sku', async () => {
    const beforeRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const beforeIds = new Set(beforeRes.result.leases.map((l) => l.uuid));

    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'create-lease',
      // sku-uuid:quantity
      args: [`${skuUuid}:1`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const afterRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const newLease = afterRes.result.leases.find((l) => !beforeIds.has(l.uuid));
    expect(newLease).toBeDefined();
    activeLeaseUuid = newLease!.uuid;
  });

  it('query: billing lease (singular) returns the just-created lease by UUID', async () => {
    const result = await client.callTool<{
      result: { lease: { uuid: string; tenant: string } };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'lease',
      args: [activeLeaseUuid],
    });
    expect(result.result.lease.uuid).toBe(activeLeaseUuid);
    expect(result.result.lease.tenant).toBe(testAddress);
    if (perStream) {
      // The chain no longer sets Lease.last_settled_at. manifestjs 4 decoded
      // the missing field over RPC as the current time; manifestjs 5 leaves it
      // out.
      expect(result.result.lease).not.toHaveProperty('lastSettledAt');
    } else {
      // A per-lease chain sets it from the block that created the lease.
      const { lastSettledAt } = result.result.lease as {
        lastSettledAt?: string;
      };
      expect(Number.isNaN(Date.parse(lastSettledAt ?? ''))).toBe(false);
    }
  });

  const transports = [
    { transport: 'RPC', pick: () => client },
    { transport: 'REST', pick: () => restClient },
  ];

  it.runIf(!perStream).each(transports)(
    'query: billing withdrawable-amount for the active lease over $transport',
    async ({ pick }) => {
      // Empty amount list is fine for a freshly-created lease — we only
      // need the routing path to succeed.
      const result = await pick().callTool<{
        result: { amounts: Array<{ denom: string; amount: string }> };
      }>('cosmos_query', {
        module: 'billing',
        subcommand: 'withdrawable-amount',
        args: [activeLeaseUuid],
      });
      expect(Array.isArray(result.result.amounts)).toBe(true);
    },
  );

  // A chain before manifest-ledger v2.5.0 has no stream query. Its failure
  // passes through: nothing replaces the query there.
  it.runIf(!perStream)(
    'query: billing streams-by-provider fails on a chain without streams',
    async () => {
      const err = await client.callToolExpectError('cosmos_query', {
        module: 'billing',
        subcommand: 'streams-by-provider',
        args: [providerUuid],
      });
      console.error(
        `[e2e] streams-by-provider on a per-lease chain: ${err.code} ${err.message}`,
      );
      expect(err.code).toBe('QUERY_FAILED');
    },
  );

  // The chain answers the retired per-lease query with gRPC Unimplemented. It
  // reaches a client in a different form on each transport; both must come out
  // as UNSUPPORTED_QUERY naming the replacement.
  it.runIf(perStream).each(transports)(
    'query: billing withdrawable-amount reports UNSUPPORTED_QUERY over $transport',
    async ({ pick }) => {
      const err = await pick().callToolExpectError('cosmos_query', {
        module: 'billing',
        subcommand: 'withdrawable-amount',
        args: [activeLeaseUuid],
      });
      expect(err.code).toBe('UNSUPPORTED_QUERY');
      expect(err.message).toMatch(/provider-withdrawable/);
      expect(err.details).toMatchObject({
        replacement: 'provider-withdrawable',
      });
    },
  );

  // The raw LCD answer the classifier reads. The devnet node serves REST
  // through its gRPC server, so the status arrives as itself: 501 with gRPC
  // code 12. A node with gRPC disabled serves REST through ABCI and answers 500
  // with code 2 and the status text in the message; the devnet cannot produce
  // that form, which unit tests cover.
  it.runIf(perStream)(
    'wire: the LCD answers the per-lease withdrawable route with Unimplemented',
    async () => {
      const response = await fetch(
        `${REST_URL}/liftedinit/billing/v1/lease/${activeLeaseUuid}/withdrawable`,
      );
      const body = (await response.json()) as {
        code?: number;
        message?: string;
      };
      expect(response.status).toBe(501);
      expect(body.code).toBe(12);
      expect(body.message).toMatch(/settlement is per stream/);
    },
  );

  it('tx: billing acknowledge-lease (flow A) — provider self-acknowledges (probe)', async ({
    skip,
  }) => {
    try {
      const result = await client.callTool<{ code: number }>('cosmos_tx', {
        module: 'billing',
        subcommand: 'acknowledge-lease',
        args: [activeLeaseUuid],
        wait_for_confirmation: true,
      });
      expect(result.code).toBe(0);
    } catch (err) {
      // Only swallow chain-side rejection (TX_FAILED). Routing-layer
      // regressions (UNSUPPORTED_TX, UNKNOWN_MODULE, INVALID_ADDRESS,
      // transport failures) must surface — they are not "self-ack
      // disallowed", they are bugs.
      const code = parseToolErrorCode(err);
      if (code !== 'TX_FAILED') {
        throw err;
      }
      selfAckOk = false;
      skip(
        'provider self-acknowledgement was rejected; dependent close and withdraw tests cannot run',
      );
    }
  });

  // An acknowledged lease joins the stream of its (provider, tenant, denom).
  it.runIf(perStream).for(transports)(
    'query: billing streams-by-provider and streams-by-tenant list the lease stream over $transport',
    async ({ pick }, { skip }) => {
      if (!selfAckOk) {
        skip('provider self-acknowledgement was rejected by the chain');
      }
      const byProvider = await pick().callTool<{
        result: { streams: StreamJson[]; nextKey?: string };
      }>('cosmos_query', {
        module: 'billing',
        subcommand: 'streams-by-provider',
        args: [providerUuid],
      });
      // The test wallet's provider has this one tenant and one denom.
      expect(byProvider.result.streams).toHaveLength(1);
      expect(byProvider.result).not.toHaveProperty('nextKey');
      const [stream] = byProvider.result.streams;
      expect(stream).toMatchObject({
        providerUuid,
        tenant: testAddress,
        denom: PWR_DENOM,
        // 7200 upwr per hour, quantity 1.
        state: { rate: '2', leaseCount: '1' },
      });
      expect(Number.isNaN(Date.parse(stream.state.lastSettledAt))).toBe(false);

      // The tenant also pays other providers' streams in other test files.
      const byTenant = await pick().callTool<{
        result: { streams: StreamJson[] };
      }>('cosmos_query', {
        module: 'billing',
        subcommand: 'streams-by-tenant',
        args: [testAddress, '--limit', '1000'],
      });
      expect(
        byTenant.result.streams.find(
          (s) => s.providerUuid === providerUuid && s.denom === PWR_DENOM,
        ),
      ).toEqual(stream);
    },
  );

  it.runIf(perStream)(
    'tx: billing withdraw by lease UUID is rejected (deprecated mode)',
    async ({ skip }) => {
      if (!selfAckOk) {
        skip('provider self-acknowledgement was rejected by the chain');
      }
      const err = await client.callToolExpectError('cosmos_tx', {
        module: 'billing',
        subcommand: 'withdraw',
        args: [activeLeaseUuid],
        wait_for_confirmation: true,
      });
      // Refused by the gas simulation, so nothing is broadcast.
      expect(err.code).toBe('TX_FAILED');
      expect(err.message).toMatch(/lease_uuids is no longer supported/);
    },
  );

  it('tx: billing withdraw (flow A) — provider claims accrued earnings', async ({
    skip,
  }) => {
    if (!selfAckOk) {
      skip('provider self-acknowledgement was rejected by the chain');
    }
    // Wait a couple of seconds to accrue earnings (2 upwr/sec at this rate).
    await sleep(2_000);

    // Per stream the provider is the only selector; a per-lease chain still
    // takes the lease UUID, the deprecated mode the networks use today. The
    // close-lease test below must follow at once: it measures a close whose
    // simulation runs in the block of this settlement.
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'withdraw',
      args: perStream ? ['--provider', providerUuid] : [activeLeaseUuid],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });

  it('tx: billing close-lease (flow A) — closes the active lease', async ({
    skip,
  }) => {
    if (!selfAckOk) {
      skip('provider self-acknowledgement was rejected by the chain');
    }
    // On a per-stream chain a close settles the lease's stream and pays the
    // provider. The gas simulation runs at the time of the last committed
    // block, so it can miss that payout (about 28,400 gas); the default 1.5
    // multiplier has to cover it, because a tenant close is not retried on
    // out-of-gas. First measured on manifest-ledger v2.5.0: 162,634 used of
    // 214,037 declared (76%). A per-lease chain keeps the same bound.
    const result = await client.callTool<{
      code: number;
      gasUsed?: string;
      gasWanted?: string;
    }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'close-lease',
      args: [activeLeaseUuid],
      wait_for_confirmation: true,
    });
    console.error(
      `[e2e] tenant close-lease gas: used ${result.gasUsed} of ${result.gasWanted}`,
    );
    expect(result.code).toBe(0);
    // Fails before the margin is gone, not when a close runs out of gas.
    expect(Number(result.gasUsed) / Number(result.gasWanted)).toBeLessThan(0.9);
  });

  // ==========================================================================
  // 4. Billing flow B — create → reject (provider rejects a fresh lease)
  // ==========================================================================
  it('tx: billing create-lease (flow B) for the rejection path', async () => {
    const beforeRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const beforeIds = new Set(beforeRes.result.leases.map((l) => l.uuid));

    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'create-lease',
      args: [`${skuUuid}:1`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const afterRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const newLease = afterRes.result.leases.find((l) => !beforeIds.has(l.uuid));
    expect(newLease).toBeDefined();
    rejectableLeaseUuid = newLease!.uuid;
  });

  it('tx: billing reject-lease (flow B)', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'reject-lease',
      args: [rejectableLeaseUuid, '--reason', 'not-provisioning-during-e2e'],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });

  // ==========================================================================
  // 5. Billing flow C — create → cancel (tenant cancels a fresh lease)
  // ==========================================================================
  it('tx: billing create-lease (flow C) for the cancellation path', async () => {
    const beforeRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const beforeIds = new Set(beforeRes.result.leases.map((l) => l.uuid));

    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'create-lease',
      args: [`${skuUuid}:1`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const afterRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const newLease = afterRes.result.leases.find((l) => !beforeIds.has(l.uuid));
    expect(newLease).toBeDefined();
    cancellableLeaseUuid = newLease!.uuid;
  });

  it('tx: billing cancel-lease (flow C)', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'cancel-lease',
      args: [cancellableLeaseUuid],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });

  // ==========================================================================
  // 6. SKU cleanup — deactivate-sku, deactivate-provider
  //
  // Both must run after all leases on the SKU are settled, otherwise the
  // chain typically rejects with "still in use".
  // ==========================================================================

  // If self-ack was rejected upstream, flow A's lease was created but never
  // acknowledged/closed — it's still bound to the SKU. Cancel it before
  // deactivation. cancel-lease is tenant-only and works on any non-terminal
  // lease, so it's a safe terminal action regardless of state. When self-ack
  // succeeded, verify the earlier close left the lease terminal instead of
  // reporting an inert cleanup test as skipped.
  it('cleanup: flow A lease is terminal before SKU deactivation', async () => {
    if (selfAckOk) {
      const result = await client.callTool<{
        result: { lease: { state: LeaseState } };
      }>('cosmos_query', {
        module: 'billing',
        subcommand: 'lease',
        args: [activeLeaseUuid],
      });
      expect(result.result.lease.state).toBe(LeaseState.LEASE_STATE_CLOSED);
    } else {
      const result = await client.callTool<{ code: number }>('cosmos_tx', {
        module: 'billing',
        subcommand: 'cancel-lease',
        args: [activeLeaseUuid],
        wait_for_confirmation: true,
      });
      expect(result.code).toBe(0);
    }
  });

  // create-lease-for-tenant routes through the MsgCreateLeaseForTenant
  // handler with `authority: senderAddress`. The chain validates the
  // authority against `billing.params.allowed_list`; init_chain.sh seeds
  // the test wallet into that list (so the create-provider test can
  // self-register), which means this call is *authorized* on the devnet
  // and the expected outcome is success.
  //
  // Must run before `deactivate-sku` below: with an inactive SKU, the
  // chain rejects with "sku not active" before this code path can prove
  // the routing.
  //
  // Cleanup: the call creates a real lease, so we cancel it immediately
  // after to avoid state leak (the lease is bound to the SKU and would
  // block deactivation).
  let tenantLeaseUuid: string | undefined;
  it('tx: billing create-lease-for-tenant succeeds when authority is allow-listed', async () => {
    const beforeRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const beforeIds = new Set(beforeRes.result.leases.map((l) => l.uuid));

    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'create-lease-for-tenant',
      args: [testAddress, `${skuUuid}:1`],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);

    const afterRes = await client.callTool<{
      result: { leases: Array<{ uuid: string }> };
    }>('cosmos_query', {
      module: 'billing',
      subcommand: 'leases-by-tenant',
      args: [testAddress],
    });
    const newLease = afterRes.result.leases.find((l) => !beforeIds.has(l.uuid));
    expect(newLease).toBeDefined();
    tenantLeaseUuid = newLease!.uuid;
  });

  it('cleanup: cancel the create-lease-for-tenant probe lease', async ({
    skip,
  }) => {
    if (!tenantLeaseUuid) {
      skip('create-lease-for-tenant did not produce a lease to clean up');
    }
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'billing',
      subcommand: 'cancel-lease',
      args: [tenantLeaseUuid],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });

  it('tx: sku deactivate-sku', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'sku',
      subcommand: 'deactivate-sku',
      args: [skuUuid],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });

  it('tx: sku deactivate-provider', async () => {
    const result = await client.callTool<{ code: number }>('cosmos_tx', {
      module: 'sku',
      subcommand: 'deactivate-provider',
      args: [providerUuid],
      wait_for_confirmation: true,
    });
    expect(result.code).toBe(0);
  });
});
