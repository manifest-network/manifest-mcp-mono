import { LeaseState } from '@manifest-network/manifestjs/dist/codegen/liftedinit/billing/v1/types.js';
import { describe, expect, it, vi } from 'vitest';
import { makeMockQueryClient, makeReadCtx } from '../__test-utils__/mocks.js';
import type { CosmosClientManager } from '../client.js';
import { ManifestMCPError, ManifestMCPErrorCode } from '../types.js';
import {
  getBillingParams,
  getLease,
  getLeaseByCustomDomain,
  getLeasesByTenant,
  getProviders,
  getSKUs,
  getWithdrawableAmount,
} from './reads.js';

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';

describe('getLeasesByTenant', () => {
  it('returns branded leases + total and assembles the PageRequest (countTotal)', async () => {
    const client = makeMockQueryClient({
      billing: {
        activeLeases: [
          {
            uuid: 'lease-uuid-1',
            providerUuid: 'provider-uuid-1',
            createdAt: new Date(0),
          },
        ],
      },
    });
    const result = await getLeasesByTenant(makeReadCtx({ query: client }), {
      tenant: 'manifest1tenant',
      stateFilter: LeaseState.LEASE_STATE_ACTIVE,
    });
    expect(result.leases).toHaveLength(1);
    // brands erase at runtime — values pass through unchanged
    expect(result.leases[0].uuid).toBe('lease-uuid-1');
    expect(result.leases[0].providerUuid).toBe('provider-uuid-1');
    // the leasesByTenant mock fixture omits items — the runtime guard materializes []
    expect(result.leases[0].items).toEqual([]);
    expect(
      vi.mocked(client.liftedinit.billing.v1.leasesByTenant),
    ).toHaveBeenCalledWith({
      tenant: 'manifest1tenant',
      stateFilter: LeaseState.LEASE_STATE_ACTIVE,
      pagination: {
        key: new Uint8Array(),
        offset: 0n,
        limit: 50n,
        countTotal: true,
        reverse: false,
      },
    });
  });

  it('falls back total to 0n when pagination is absent', async () => {
    const client = makeMockQueryClient();
    const result = await getLeasesByTenant(makeReadCtx({ query: client }), {
      tenant: 'manifest1tenant',
      stateFilter: LeaseState.LEASE_STATE_ACTIVE,
    });
    expect(result.total).toBe(0n);
  });

  it('honours limit/offset when supplied', async () => {
    const client = makeMockQueryClient();
    await getLeasesByTenant(makeReadCtx({ query: client }), {
      tenant: 'manifest1tenant',
      stateFilter: LeaseState.LEASE_STATE_ACTIVE,
      limit: 10n,
      offset: 5n,
    });
    expect(
      vi.mocked(client.liftedinit.billing.v1.leasesByTenant),
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        pagination: expect.objectContaining({ offset: 5n, limit: 10n }),
      }),
    );
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient();
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getLeasesByTenant(ctx, {
      tenant: 'manifest1tenant',
      stateFilter: LeaseState.LEASE_STATE_ACTIVE,
    });
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });

  it('passes reverse:true into the PageRequest when requested', async () => {
    const client = makeMockQueryClient();
    await getLeasesByTenant(makeReadCtx({ query: client }), {
      tenant: 'manifest1tenant',
      stateFilter: LeaseState.LEASE_STATE_ACTIVE,
      reverse: true,
    });
    expect(
      vi.mocked(client.liftedinit.billing.v1.leasesByTenant),
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        pagination: expect.objectContaining({ reverse: true }),
      }),
    );
  });
});

describe('getLease', () => {
  it('returns a branded lease', async () => {
    const client = makeMockQueryClient({
      billing: {
        lease: {
          uuid: 'lease-uuid-1',
          state: LeaseState.LEASE_STATE_ACTIVE,
          providerUuid: 'provider-uuid-1',
          createdAt: new Date(0),
        },
      },
    });
    const result = await getLease(makeReadCtx({ query: client }), VALID_UUID);
    expect(result).not.toBeNull();
    expect(result?.uuid).toBe('lease-uuid-1');
    expect(result?.providerUuid).toBe('provider-uuid-1');
    // partial fixture omits items — the runtime guard materializes []
    expect(result?.items).toEqual([]);
  });

  it('returns null when the chain returns {lease: null}', async () => {
    const client = makeMockQueryClient();
    const result = await getLease(makeReadCtx({ query: client }), VALID_UUID);
    expect(result).toBeNull();
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient({
      billing: {
        lease: {
          uuid: 'lease-uuid-1',
          state: LeaseState.LEASE_STATE_ACTIVE,
          providerUuid: 'provider-uuid-1',
          createdAt: new Date(0),
        },
      },
    });
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getLease(ctx, VALID_UUID);
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('getLeaseByCustomDomain', () => {
  it('returns a branded lease + serviceName', async () => {
    const client = makeMockQueryClient();
    const result = await getLeaseByCustomDomain(
      makeReadCtx({ query: client }),
      'app.example.com',
    );
    expect(result).not.toBeNull();
    if (result === null) throw new Error('unreachable — guarded above');
    // brands erase at runtime — values pass through unchanged
    expect(result.lease.uuid).toBe('lease-uuid-1');
    expect(result.lease.tenant).toBe('manifest1tenant');
    expect(result.lease.providerUuid).toBe('provider-uuid-1');
    expect(result.serviceName).toBe('web');
    expect(
      vi.mocked(client.liftedinit.billing.v1.leaseByCustomDomain),
    ).toHaveBeenCalledWith({ customDomain: 'app.example.com' });
  });

  it('wraps a non-ManifestMCPError rejection as QUERY_FAILED with customDomain context', async () => {
    const client = makeMockQueryClient();
    vi.mocked(
      client.liftedinit.billing.v1.leaseByCustomDomain,
    ).mockRejectedValueOnce(new Error('boom'));
    await expect(
      getLeaseByCustomDomain(makeReadCtx({ query: client }), 'app.example.com'),
    ).rejects.toMatchObject({
      code: ManifestMCPErrorCode.QUERY_FAILED,
      details: { customDomain: 'app.example.com' },
    });
  });

  it('rethrows a ManifestMCPError untouched', async () => {
    const client = makeMockQueryClient();
    const original = new ManifestMCPError(
      ManifestMCPErrorCode.INVALID_CONFIG,
      'already mapped',
    );
    vi.mocked(
      client.liftedinit.billing.v1.leaseByCustomDomain,
    ).mockRejectedValueOnce(original);
    await expect(
      getLeaseByCustomDomain(makeReadCtx({ query: client }), 'app.example.com'),
    ).rejects.toBe(original);
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient();
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getLeaseByCustomDomain(ctx, 'app.example.com');
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('getLeaseByCustomDomain not-found (ENG-536)', () => {
  it('returns null for an unclaimed FQDN', async () => {
    const client = makeMockQueryClient();
    vi.mocked(
      client.liftedinit.billing.v1.leaseByCustomDomain,
    ).mockRejectedValue(
      new ManifestMCPError(
        ManifestMCPErrorCode.NOT_FOUND,
        'no lease with custom_domain app.example.com',
        {
          httpStatus: 404,
          grpcCode: 5,
          grpcMessage: 'no lease with custom_domain app.example.com',
        },
      ),
    );
    await expect(
      getLeaseByCustomDomain(makeReadCtx({ query: client }), 'app.example.com'),
    ).resolves.toBeNull();
  });

  it('rethrows a transient failure', async () => {
    const client = makeMockQueryClient();
    vi.mocked(
      client.liftedinit.billing.v1.leaseByCustomDomain,
    ).mockRejectedValue(
      new ManifestMCPError(ManifestMCPErrorCode.QUERY_FAILED, 'boom', {
        httpStatus: 503,
      }),
    );
    await expect(
      getLeaseByCustomDomain(makeReadCtx({ query: client }), 'app.example.com'),
    ).rejects.toMatchObject({
      code: ManifestMCPErrorCode.QUERY_FAILED,
    });
  });
});

describe('getSKUs', () => {
  it('returns branded SKUs and calls the wire method with {activeOnly} only', async () => {
    const client = makeMockQueryClient({
      sku: {
        skus: [
          { uuid: 'sku-uuid-1', name: 'web', providerUuid: 'provider-uuid-1' },
        ],
      },
    });
    const result = await getSKUs(makeReadCtx({ query: client }), {
      activeOnly: true,
    });
    expect(result).toHaveLength(1);
    // brands erase at runtime — values pass through unchanged
    expect(result[0].uuid).toBe('sku-uuid-1');
    expect(result[0].providerUuid).toBe('provider-uuid-1');
    expect(vi.mocked(client.liftedinit.sku.v1.sKUs)).toHaveBeenCalledWith({
      activeOnly: true,
    });
  });

  it('defaults activeOnly to true when omitted', async () => {
    const client = makeMockQueryClient();
    await getSKUs(makeReadCtx({ query: client }), {});
    expect(vi.mocked(client.liftedinit.sku.v1.sKUs)).toHaveBeenCalledWith({
      activeOnly: true,
    });
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient();
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getSKUs(ctx, { activeOnly: true });
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('getProviders', () => {
  it('returns branded providers (address + payoutAddress) and calls the wire method with {activeOnly} only', async () => {
    const client = makeMockQueryClient({
      sku: {
        providers: [
          {
            uuid: 'provider-uuid-1',
            address: 'manifest1provider',
            payoutAddress: 'manifest1payout',
            apiUrl: 'https://provider.example.com',
            active: true,
          },
        ],
      },
    });
    const result = await getProviders(makeReadCtx({ query: client }), {
      activeOnly: true,
    });
    expect(result).toHaveLength(1);
    // brands erase at runtime — values pass through unchanged
    expect(result[0].uuid).toBe('provider-uuid-1');
    expect(result[0].address).toBe('manifest1provider');
    expect(result[0].payoutAddress).toBe('manifest1payout');
    expect(vi.mocked(client.liftedinit.sku.v1.providers)).toHaveBeenCalledWith({
      activeOnly: true,
    });
  });

  it('defaults activeOnly to true when omitted', async () => {
    const client = makeMockQueryClient();
    await getProviders(makeReadCtx({ query: client }), {});
    expect(vi.mocked(client.liftedinit.sku.v1.providers)).toHaveBeenCalledWith({
      activeOnly: true,
    });
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient();
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getProviders(ctx, { activeOnly: true });
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('getBillingParams', () => {
  it('returns the unbranded billing Params', async () => {
    const client = makeMockQueryClient();
    const result = await getBillingParams(makeReadCtx({ query: client }));
    expect(result.maxLeasesPerTenant).toBe(10n);
    expect(vi.mocked(client.liftedinit.billing.v1.params)).toHaveBeenCalledWith(
      {},
    );
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient();
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getBillingParams(ctx);
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });
});

describe('getWithdrawableAmount', () => {
  it('returns the unbranded Coin[] amounts', async () => {
    const client = makeMockQueryClient({
      billing: {
        withdrawableAmount: [{ denom: 'upwr', amount: '100' }],
      },
    });
    const result = await getWithdrawableAmount(
      makeReadCtx({ query: client }),
      VALID_UUID,
    );
    expect(result).toEqual([{ denom: 'upwr', amount: '100' }]);
    expect(
      vi.mocked(client.liftedinit.billing.v1.withdrawableAmount),
    ).toHaveBeenCalledWith({ leaseUuid: VALID_UUID });
  });

  it('acquires the rate-limit token exactly once', async () => {
    const client = makeMockQueryClient();
    const acquireRateLimit = vi.fn();
    const ctx = makeReadCtx({
      query: client,
      chain: { acquireRateLimit } as unknown as CosmosClientManager,
    });
    await getWithdrawableAmount(ctx, VALID_UUID);
    expect(acquireRateLimit).toHaveBeenCalledTimes(1);
  });
});

const NOT_FOUND_ERR = new ManifestMCPError(
  ManifestMCPErrorCode.NOT_FOUND,
  'lease not found',
  {
    httpStatus: 404,
    grpcCode: 5,
    grpcMessage: 'lease not found',
  },
);

describe('getLease not-found (ENG-536)', () => {
  it('returns null when the chain says the lease is absent', async () => {
    const client = makeMockQueryClient();
    vi.mocked(client.liftedinit.billing.v1.lease).mockRejectedValue(
      NOT_FOUND_ERR,
    );
    await expect(
      getLease(makeReadCtx({ query: client }), VALID_UUID),
    ).resolves.toBeNull();
  });

  it('rethrows a transient failure rather than reporting absence', async () => {
    const client = makeMockQueryClient();
    vi.mocked(client.liftedinit.billing.v1.lease).mockRejectedValue(
      new ManifestMCPError(ManifestMCPErrorCode.QUERY_FAILED, 'boom', {
        httpStatus: 500,
      }),
    );
    await expect(
      getLease(makeReadCtx({ query: client }), VALID_UUID),
    ).rejects.toMatchObject({
      code: ManifestMCPErrorCode.QUERY_FAILED,
    });
  });

  // The keeper returns code:5 for a MALFORMED uuid too, so without this guard a
  // typo would silently read as "absent".
  it('rejects a malformed uuid with INVALID_ARGUMENT without issuing a read', async () => {
    const client = makeMockQueryClient();
    await expect(
      getLease(makeReadCtx({ query: client }), 'not-a-uuid'),
    ).rejects.toMatchObject({
      code: ManifestMCPErrorCode.INVALID_ARGUMENT,
    });
    expect(client.liftedinit.billing.v1.lease).not.toHaveBeenCalled();
  });
});

// manifest-ledger v2.5.0 settles billing per stream: the chain keeps the method
// but answers gRPC Unimplemented. The read reports that as a permanent
// UNSUPPORTED_QUERY naming the replacement, never as "no such lease".
describe('getWithdrawableAmount on a per-stream chain (ledger v2.5.0)', () => {
  const KEEPER_TEXT =
    'per-lease withdrawable amounts are no longer available: settlement is per stream, use ProviderWithdrawable or StreamsByProvider';

  it.each([
    [
      'LCD',
      new ManifestMCPError(
        ManifestMCPErrorCode.QUERY_FAILED,
        'LCD query "withdrawableAmount" failed: Request failed with status code 501',
        { httpStatus: 501, grpcCode: 12, grpcMessage: KEEPER_TEXT },
      ),
    ],
    [
      'RPC',
      new Error(
        `Query failed with (6): rpc error: code = Unimplemented desc = ${KEEPER_TEXT}: unknown request`,
      ),
    ],
    [
      // REST on a node with gRPC disabled: the SDK serves the query through
      // ABCI and reports the keeper's status as gRPC Unknown.
      'REST-over-ABCI',
      new ManifestMCPError(
        ManifestMCPErrorCode.QUERY_FAILED,
        'LCD query "withdrawableAmount" failed: Request failed with status code 500',
        {
          httpStatus: 500,
          grpcCode: 2,
          grpcMessage: `rpc error: code = Unimplemented desc = ${KEEPER_TEXT}: unknown request`,
        },
      ),
    ],
  ])(
    'rejects the %s answer with UNSUPPORTED_QUERY naming the replacement',
    async (_transport, chainError) => {
      const client = makeMockQueryClient();
      vi.mocked(
        client.liftedinit.billing.v1.withdrawableAmount,
      ).mockRejectedValue(chainError);
      const error = await getWithdrawableAmount(
        makeReadCtx({ query: client }),
        VALID_UUID,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ManifestMCPError);
      expect(error).toMatchObject({
        code: ManifestMCPErrorCode.UNSUPPORTED_QUERY,
        details: { replacement: 'provider-withdrawable' },
      });
      expect((error as ManifestMCPError).message).toMatch(
        /per stream.*providerWithdrawable/s,
      );
    },
  );

  it('leaves any other failure unchanged', async () => {
    const client = makeMockQueryClient();
    const boom = new ManifestMCPError(
      ManifestMCPErrorCode.QUERY_FAILED,
      'boom',
      { httpStatus: 500, grpcCode: 13 },
    );
    vi.mocked(
      client.liftedinit.billing.v1.withdrawableAmount,
    ).mockRejectedValue(boom);
    await expect(
      getWithdrawableAmount(makeReadCtx({ query: client }), VALID_UUID),
    ).rejects.toBe(boom);
  });

  it('rethrows the original rejection when its details cannot be read', async () => {
    const client = makeMockQueryClient();
    const original = Object.defineProperty(
      new ManifestMCPError(ManifestMCPErrorCode.INVALID_CONFIG, 'bad config'),
      'details',
      {
        get() {
          throw new Error('fetch failed');
        },
      },
    );
    vi.mocked(
      client.liftedinit.billing.v1.withdrawableAmount,
    ).mockRejectedValue(original);
    await expect(
      getWithdrawableAmount(makeReadCtx({ query: client }), VALID_UUID),
    ).rejects.toBe(original);
  });
});

describe('getWithdrawableAmount not-found (ENG-536)', () => {
  it('returns null when the lease is absent', async () => {
    const client = makeMockQueryClient();
    vi.mocked(
      client.liftedinit.billing.v1.withdrawableAmount,
    ).mockRejectedValue(NOT_FOUND_ERR);
    await expect(
      getWithdrawableAmount(makeReadCtx({ query: client }), VALID_UUID),
    ).resolves.toBeNull();
  });

  it('rejects a malformed uuid with INVALID_ARGUMENT without issuing a read', async () => {
    const client = makeMockQueryClient();
    await expect(
      getWithdrawableAmount(makeReadCtx({ query: client }), 'not-a-uuid'),
    ).rejects.toMatchObject({
      code: ManifestMCPErrorCode.INVALID_ARGUMENT,
    });
    // Pins the "assertUuid precedes the read" ordering (parity with getLease):
    // a regression that moved validation after withReadSignal would issue a read.
    expect(
      client.liftedinit.billing.v1.withdrawableAmount,
    ).not.toHaveBeenCalled();
  });
});
