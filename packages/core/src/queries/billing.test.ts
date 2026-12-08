import { toBase64 } from '@cosmjs/encoding';
import { describe, expect, it, vi } from 'vitest';
import { ManifestMCPError, ManifestMCPErrorCode } from '../types.js';
import { routeBillingQuery } from './billing.js';

/** Reach a mocked query method on the `as never`-typed mock client. */
function mockMethod(qc: unknown, method: string): ReturnType<typeof vi.fn> {
  return (
    qc as {
      liftedinit: {
        billing: { v1: Record<string, ReturnType<typeof vi.fn>> };
      };
    }
  ).liftedinit.billing.v1[method];
}

/** One settlement stream, shaped as manifestjs 5 decodes it. */
const STREAM = {
  providerUuid: '01912345-6789-7abc-8def-0123456789ab',
  tenant: 'manifest1abc',
  denom: 'upwr',
  state: {
    rate: '12',
    lastSettledAt: new Date('2026-12-08T00:00:00.000Z'),
    leaseCount: 2n,
    exhaustedAt: undefined,
    remainder: '0',
    arrears: '0',
  },
};

function makeMockBillingClient(overrides?: {
  creditAccount?: {
    creditAccount?: unknown;
    balances?: unknown;
    availableBalances?: unknown;
  };
  providerWithdrawable?: {
    amounts?: unknown;
    leaseCount?: bigint;
    pagination?: { nextKey?: Uint8Array };
  };
  leaseByCustomDomain?: {
    lease?: unknown;
    serviceName?: string;
  };
}) {
  const creditAccount = overrides?.creditAccount ?? {
    creditAccount: {
      tenant: 'manifest1abc',
      activeLeaseCount: 0n,
      pendingLeaseCount: 0n,
      reservedAmounts: [],
    },
    balances: [{ denom: 'upwr', amount: '10000' }],
    availableBalances: [{ denom: 'upwr', amount: '9500' }],
  };
  const providerWithdrawable = overrides?.providerWithdrawable ?? {
    amounts: [{ denom: 'upwr', amount: '500' }],
    leaseCount: 3n,
    pagination: { nextKey: new Uint8Array() },
  };
  const leaseByCustomDomain = overrides?.leaseByCustomDomain ?? {
    lease: { uuid: 'lease-1', tenant: 'manifest1abc' },
    serviceName: 'web',
  };

  return {
    liftedinit: {
      billing: {
        v1: {
          creditAccount: vi.fn().mockResolvedValue(creditAccount),
          providerWithdrawable: vi.fn().mockResolvedValue(providerWithdrawable),
          withdrawableAmount: vi
            .fn()
            .mockResolvedValue({ amounts: [{ denom: 'upwr', amount: '7' }] }),
          leaseByCustomDomain: vi.fn().mockResolvedValue(leaseByCustomDomain),
          streamsByProvider: vi.fn().mockResolvedValue({
            streams: [STREAM],
            pagination: { nextKey: new Uint8Array() },
          }),
          streamsByTenant: vi.fn().mockResolvedValue({
            streams: [STREAM],
            pagination: { nextKey: new Uint8Array() },
          }),
        },
      },
    },
  } as never;
}

describe('routeBillingQuery', () => {
  describe('credit-account', () => {
    it('surfaces creditAccount, balances, and availableBalances from the response', async () => {
      const qc = makeMockBillingClient();
      const result = await routeBillingQuery(qc, 'credit-account', [
        'manifest1abc',
      ]);
      expect(result).toEqual({
        creditAccount: expect.objectContaining({ tenant: 'manifest1abc' }),
        balances: [{ denom: 'upwr', amount: '10000' }],
        availableBalances: [{ denom: 'upwr', amount: '9500' }],
      });
    });

    it('throws when tenant address is missing', async () => {
      const qc = makeMockBillingClient();
      await expect(
        routeBillingQuery(qc, 'credit-account', []),
      ).rejects.toThrow();
    });
  });

  describe('withdrawable-amount', () => {
    const LEASE = '01912345-6789-7abc-8def-0123456789ab';

    it('surfaces the lease amounts on a chain that settles per lease', async () => {
      const qc = makeMockBillingClient();
      await expect(
        routeBillingQuery(qc, 'withdrawable-amount', [LEASE]),
      ).resolves.toEqual({ amounts: [{ denom: 'upwr', amount: '7' }] });
    });

    // manifest-ledger v2.5.0 answers this method with gRPC Unimplemented.
    it('reports UNSUPPORTED_QUERY naming provider-withdrawable on a per-stream chain', async () => {
      const qc = makeMockBillingClient();
      mockMethod(qc, 'withdrawableAmount').mockRejectedValue(
        new Error(
          'Query failed with (6): rpc error: code = Unimplemented desc = per-lease withdrawable amounts are no longer available: settlement is per stream, use ProviderWithdrawable or StreamsByProvider: unknown request',
        ),
      );
      const error = await routeBillingQuery(qc, 'withdrawable-amount', [
        LEASE,
      ]).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ManifestMCPError);
      expect(error).toMatchObject({
        code: ManifestMCPErrorCode.UNSUPPORTED_QUERY,
        details: { replacement: 'provider-withdrawable' },
      });
      expect((error as ManifestMCPError).message).toMatch(
        /per stream.*billing provider-withdrawable/s,
      );
    });

    // REST on a node with gRPC disabled: served through ABCI, reported as
    // gRPC Unknown (HTTP 500) with the keeper's status text in the message.
    it('reports UNSUPPORTED_QUERY for the REST-over-ABCI answer', async () => {
      const qc = makeMockBillingClient();
      mockMethod(qc, 'withdrawableAmount').mockRejectedValue(
        new ManifestMCPError(
          ManifestMCPErrorCode.QUERY_FAILED,
          'LCD query "withdrawableAmount" failed: Request failed with status code 500',
          {
            httpStatus: 500,
            grpcCode: 2,
            grpcMessage:
              'rpc error: code = Unimplemented desc = per-lease withdrawable amounts are no longer available: settlement is per stream, use ProviderWithdrawable or StreamsByProvider: unknown request',
          },
        ),
      );
      await expect(
        routeBillingQuery(qc, 'withdrawable-amount', [LEASE]),
      ).rejects.toMatchObject({
        code: ManifestMCPErrorCode.UNSUPPORTED_QUERY,
        details: { replacement: 'provider-withdrawable' },
      });
    });

    it('leaves any other failure unchanged', async () => {
      const qc = makeMockBillingClient();
      const boom = new Error('socket hang up');
      mockMethod(qc, 'withdrawableAmount').mockRejectedValue(boom);
      await expect(
        routeBillingQuery(qc, 'withdrawable-amount', [LEASE]),
      ).rejects.toBe(boom);
    });
  });

  describe('provider-withdrawable', () => {
    it('surfaces amounts and leaseCount; omits nextKey when the response cursor is empty (last page)', async () => {
      const qc = makeMockBillingClient();
      const result = await routeBillingQuery(qc, 'provider-withdrawable', [
        'provider-uuid-1',
      ]);
      expect(result).toEqual({
        amounts: [{ denom: 'upwr', amount: '500' }],
        leaseCount: 3n,
      });
      expect(result).not.toHaveProperty('nextKey');
    });

    it('surfaces nextKey as base64 when more pages remain', async () => {
      const cursor = new Uint8Array([1, 2, 3, 4]);
      const qc = makeMockBillingClient({
        providerWithdrawable: {
          amounts: [{ denom: 'upwr', amount: '100' }],
          leaseCount: 100n,
          pagination: { nextKey: cursor },
        },
      });
      const result = await routeBillingQuery(qc, 'provider-withdrawable', [
        'provider-uuid-1',
      ]);
      expect(result).toEqual({
        amounts: [{ denom: 'upwr', amount: '100' }],
        leaseCount: 100n,
        nextKey: toBase64(cursor),
      });
    });

    it('forwards --limit to the query as pagination.limit', async () => {
      const qc = makeMockBillingClient();
      await routeBillingQuery(qc, 'provider-withdrawable', [
        '--limit',
        '5',
        'provider-uuid-1',
      ]);
      const fn = mockMethod(qc, 'providerWithdrawable');
      expect(fn).toHaveBeenCalledOnce();
      const req = fn.mock.calls[0][0];
      expect(req.providerUuid).toBe('provider-uuid-1');
      expect(req.pagination?.limit).toBe(5n);
    });

    it('forwards --key (base64 cursor) to the query as pagination.key', async () => {
      const cursor = new Uint8Array([9, 8, 7]);
      const qc = makeMockBillingClient();
      await routeBillingQuery(qc, 'provider-withdrawable', [
        '--key',
        toBase64(cursor),
        'provider-uuid-1',
      ]);
      const fn = mockMethod(qc, 'providerWithdrawable');
      expect(fn).toHaveBeenCalledOnce();
      const req = fn.mock.calls[0][0];
      expect(req.providerUuid).toBe('provider-uuid-1');
      expect(req.pagination?.key).toBeInstanceOf(Uint8Array);
      expect(req.pagination?.key).toEqual(cursor);
    });

    it('rejects a non-base64 --key with QUERY_FAILED', async () => {
      const qc = makeMockBillingClient();
      await expect(
        routeBillingQuery(qc, 'provider-withdrawable', [
          '--key',
          'not!base64!',
          'provider-uuid-1',
        ]),
      ).rejects.toMatchObject({ code: ManifestMCPErrorCode.QUERY_FAILED });
    });

    it('throws when provider uuid is missing', async () => {
      const qc = makeMockBillingClient();
      await expect(
        routeBillingQuery(qc, 'provider-withdrawable', []),
      ).rejects.toThrow();
    });
  });

  // manifest-ledger v2.5.0: one stream per (provider, tenant, denom).
  describe.each([
    {
      subcommand: 'streams-by-provider',
      method: 'streamsByProvider',
      field: 'providerUuid',
      id: '01912345-6789-7abc-8def-0123456789ab',
    },
    {
      subcommand: 'streams-by-tenant',
      method: 'streamsByTenant',
      field: 'tenant',
      id: 'manifest1abc',
    },
  ])('$subcommand', ({ subcommand, method, field, id }) => {
    it('surfaces the streams; omits nextKey on the last page', async () => {
      const qc = makeMockBillingClient();
      const result = await routeBillingQuery(qc, subcommand, [id]);
      expect(result).toStrictEqual({ streams: [STREAM] });
      const req = mockMethod(qc, method).mock.calls[0][0];
      expect(req[field]).toBe(id);
      expect(req.pagination?.limit).toBe(100n);
    });

    it('surfaces nextKey as base64 when more pages remain', async () => {
      const cursor = new Uint8Array([1, 2, 3, 4]);
      const qc = makeMockBillingClient();
      mockMethod(qc, method).mockResolvedValue({
        streams: [STREAM],
        pagination: { nextKey: cursor },
      });
      await expect(
        routeBillingQuery(qc, subcommand, [id]),
      ).resolves.toStrictEqual({
        streams: [STREAM],
        nextKey: toBase64(cursor),
      });
    });

    it('forwards --limit and --key as the request pagination', async () => {
      const cursor = new Uint8Array([9, 8, 7]);
      const qc = makeMockBillingClient();
      await routeBillingQuery(qc, subcommand, [
        '--limit',
        '5',
        '--key',
        toBase64(cursor),
        id,
      ]);
      const fn = mockMethod(qc, method);
      expect(fn).toHaveBeenCalledOnce();
      const req = fn.mock.calls[0][0];
      expect(req[field]).toBe(id);
      expect(req.pagination?.limit).toBe(5n);
      expect(req.pagination?.key).toEqual(cursor);
    });

    it('rejects a non-base64 --key with QUERY_FAILED before querying', async () => {
      const qc = makeMockBillingClient();
      await expect(
        routeBillingQuery(qc, subcommand, ['--key', 'not!base64!', id]),
      ).rejects.toMatchObject({ code: ManifestMCPErrorCode.QUERY_FAILED });
      expect(mockMethod(qc, method)).not.toHaveBeenCalled();
    });

    it('throws when the identifier is missing', async () => {
      const qc = makeMockBillingClient();
      await expect(routeBillingQuery(qc, subcommand, [])).rejects.toMatchObject(
        { code: ManifestMCPErrorCode.QUERY_FAILED },
      );
      expect(mockMethod(qc, method)).not.toHaveBeenCalled();
    });

    // A chain before v2.5.0 has no such method; the failure passes through.
    it('leaves a chain failure unchanged', async () => {
      const qc = makeMockBillingClient();
      const boom = new Error('unknown query path: unknown request');
      mockMethod(qc, method).mockRejectedValue(boom);
      await expect(routeBillingQuery(qc, subcommand, [id])).rejects.toBe(boom);
    });
  });

  describe('lease-by-custom-domain', () => {
    it('returns lease and serviceName from the response', async () => {
      const qc = makeMockBillingClient();
      const result = await routeBillingQuery(qc, 'lease-by-custom-domain', [
        'app.example.com',
      ]);
      expect(result).toEqual({
        lease: { uuid: 'lease-1', tenant: 'manifest1abc' },
        serviceName: 'web',
      });
    });

    it('forwards an empty serviceName for legacy 1-item leases', async () => {
      const qc = makeMockBillingClient({
        leaseByCustomDomain: {
          lease: { uuid: 'lease-2' },
          serviceName: '',
        },
      });
      const result = await routeBillingQuery(qc, 'lease-by-custom-domain', [
        'legacy.example.com',
      ]);
      expect(result).toMatchObject({ serviceName: '' });
    });

    it('rejects an empty <custom-domain> arg with INVALID_CONFIG before querying the chain', async () => {
      const qc = makeMockBillingClient();
      const billingParams = (
        qc as {
          liftedinit: {
            billing: { v1: { leaseByCustomDomain: ReturnType<typeof vi.fn> } };
          };
        }
      ).liftedinit.billing.v1.leaseByCustomDomain;
      await expect(
        routeBillingQuery(qc, 'lease-by-custom-domain', ['']),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof ManifestMCPError)) return false;
        return (
          error.code === ManifestMCPErrorCode.INVALID_CONFIG &&
          /cannot be empty/.test(error.message)
        );
      });
      expect(billingParams).not.toHaveBeenCalled();
    });

    it('throws when custom-domain arg is missing', async () => {
      const qc = makeMockBillingClient();
      await expect(
        routeBillingQuery(qc, 'lease-by-custom-domain', []),
      ).rejects.toThrow();
    });

    it('trims surrounding whitespace before querying the chain', async () => {
      const qc = makeMockBillingClient();
      const billingFn = (
        qc as {
          liftedinit: {
            billing: { v1: { leaseByCustomDomain: ReturnType<typeof vi.fn> } };
          };
        }
      ).liftedinit.billing.v1.leaseByCustomDomain;
      await routeBillingQuery(qc, 'lease-by-custom-domain', [
        '  app.example.com  ',
      ]);
      expect(billingFn).toHaveBeenCalledWith({
        customDomain: 'app.example.com',
      });
    });

    it('rejects whitespace-only <custom-domain> with INVALID_CONFIG', async () => {
      const qc = makeMockBillingClient();
      const billingFn = (
        qc as {
          liftedinit: {
            billing: { v1: { leaseByCustomDomain: ReturnType<typeof vi.fn> } };
          };
        }
      ).liftedinit.billing.v1.leaseByCustomDomain;
      await expect(
        routeBillingQuery(qc, 'lease-by-custom-domain', ['   ']),
      ).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof ManifestMCPError)) return false;
        return (
          error.code === ManifestMCPErrorCode.INVALID_CONFIG &&
          /cannot be empty/.test(error.message)
        );
      });
      expect(billingFn).not.toHaveBeenCalled();
    });
  });

  it('throws on unsupported subcommand', async () => {
    const qc = makeMockBillingClient();
    await expect(routeBillingQuery(qc, 'nonexistent', [])).rejects.toThrow();
  });
});
