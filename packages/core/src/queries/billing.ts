import { fromBase64, toBase64 } from '@cosmjs/encoding';
import type { ManifestQueryClient } from '../client.js';
import { rethrowPerLeaseWithdrawableError } from '../internals/per-lease-withdrawable.js';
import { throwUnsupportedSubcommand } from '../module-metadata.js';
import {
  type BillingParamsResult,
  type CreditAccountResult,
  type CreditAccountsResult,
  type CreditAddressResult,
  type CreditEstimateResult,
  type LeaseByCustomDomainResult,
  type LeaseResult,
  type LeasesResult,
  ManifestMCPError,
  ManifestMCPErrorCode,
  type ProviderWithdrawableResult,
  type StreamsResult,
  type WithdrawableAmountResult,
} from '../types.js';
import {
  extractCursorArg,
  extractPaginationArgs,
  type PaginationConfig,
  requireArgs,
} from './utils.js';

/** Billing query result union type */
type BillingQueryResult =
  | BillingParamsResult
  | LeaseResult
  | LeasesResult
  | CreditAccountResult
  | CreditAccountsResult
  | CreditAddressResult
  | WithdrawableAmountResult
  | ProviderWithdrawableResult
  | StreamsResult
  | CreditEstimateResult
  | LeaseByCustomDomainResult;

/**
 * Parse `[--limit <n>] [--key <base64-cursor>] <id>` for the billing queries
 * that surface a usable continuation cursor: one wire call per invocation, the
 * caller loops on the returned `nextKey`.
 */
function extractCursorPage(
  args: string[],
  subcommand: string,
  idName: string,
): { id: string; pagination: PaginationConfig } {
  const context = `billing ${subcommand}`;
  const { pagination, remainingArgs: afterLimit } = extractPaginationArgs(
    args,
    context,
  );
  const { keyBase64, remainingArgs } = extractCursorArg(afterLimit, context);
  requireArgs(remainingArgs, 1, [idName], context);
  const [id] = remainingArgs;
  if (!keyBase64) return { id, pagination };
  try {
    return { id, pagination: { ...pagination, key: fromBase64(keyBase64) } };
  } catch {
    throw new ManifestMCPError(
      ManifestMCPErrorCode.QUERY_FAILED,
      `Invalid --key: "${keyBase64}". Expected a base64-encoded pagination cursor from a previous ${subcommand} response.`,
    );
  }
}

/** The response cursor as base64, or nothing on the last page. */
function nextKeyField(nextKey: Uint8Array | undefined): { nextKey?: string } {
  return nextKey && nextKey.length > 0 ? { nextKey: toBase64(nextKey) } : {};
}

/**
 * Route billing module query to manifestjs query client
 *
 * Paginated queries support --limit flag (default: 100, max: 1000)
 */
export async function routeBillingQuery(
  queryClient: ManifestQueryClient,
  subcommand: string,
  args: string[],
): Promise<BillingQueryResult> {
  const billing = queryClient.liftedinit.billing.v1;

  switch (subcommand) {
    case 'params': {
      const result = await billing.params({});
      return { params: result.params };
    }

    case 'lease': {
      requireArgs(args, 1, ['lease-uuid'], 'billing lease');
      const [leaseUuid] = args;
      const result = await billing.lease({ leaseUuid });
      return { lease: result.lease };
    }

    case 'leases': {
      const { pagination } = extractPaginationArgs(args, 'billing leases');
      // stateFilter: 0 = LEASE_STATE_UNSPECIFIED (returns all)
      const result = await billing.leases({ stateFilter: 0, pagination });
      return { leases: result.leases, pagination: result.pagination };
    }

    case 'leases-by-tenant': {
      const { pagination, remainingArgs } = extractPaginationArgs(
        args,
        'billing leases-by-tenant',
      );
      requireArgs(
        remainingArgs,
        1,
        ['tenant-address'],
        'billing leases-by-tenant',
      );
      const [tenant] = remainingArgs;
      const result = await billing.leasesByTenant({
        tenant,
        stateFilter: 0,
        pagination,
      });
      return { leases: result.leases, pagination: result.pagination };
    }

    case 'leases-by-provider': {
      const { pagination, remainingArgs } = extractPaginationArgs(
        args,
        'billing leases-by-provider',
      );
      requireArgs(
        remainingArgs,
        1,
        ['provider-uuid'],
        'billing leases-by-provider',
      );
      const [providerUuid] = remainingArgs;
      const result = await billing.leasesByProvider({
        providerUuid,
        stateFilter: 0,
        pagination,
      });
      return { leases: result.leases, pagination: result.pagination };
    }

    case 'leases-by-sku': {
      const { pagination, remainingArgs } = extractPaginationArgs(
        args,
        'billing leases-by-sku',
      );
      requireArgs(remainingArgs, 1, ['sku-uuid'], 'billing leases-by-sku');
      const [skuUuid] = remainingArgs;
      const result = await billing.leasesBySKU({
        skuUuid,
        stateFilter: 0,
        pagination,
      });
      return { leases: result.leases, pagination: result.pagination };
    }

    case 'credit-account': {
      requireArgs(args, 1, ['tenant-address'], 'billing credit-account');
      const [tenant] = args;
      const result = await billing.creditAccount({ tenant });
      return {
        creditAccount: result.creditAccount,
        balances: result.balances,
        availableBalances: result.availableBalances,
      };
    }

    case 'credit-accounts': {
      const { pagination } = extractPaginationArgs(
        args,
        'billing credit-accounts',
      );
      const result = await billing.creditAccounts({ pagination });
      return {
        creditAccounts: result.creditAccounts,
        pagination: result.pagination,
      };
    }

    case 'credit-address': {
      requireArgs(args, 1, ['tenant-address'], 'billing credit-address');
      const [tenant] = args;
      const result = await billing.creditAddress({ tenant });
      return { creditAddress: result.creditAddress };
    }

    case 'withdrawable-amount': {
      requireArgs(args, 1, ['lease-uuid'], 'billing withdrawable-amount');
      const [leaseUuid] = args;
      // Deprecated: a chain that settles billing per stream (manifest-ledger
      // v2.5.0) answers this method with Unimplemented. It still answers on a
      // chain up to v2.4.0, so the subcommand stays until those are gone.
      const result = await billing
        .withdrawableAmount({ leaseUuid })
        .catch(rethrowPerLeaseWithdrawableError);
      return { amounts: result.amounts };
    }

    case 'provider-withdrawable': {
      // ENG-475 (manifestjs >= 3.0.0): the chain paginates provider-withdrawable
      // with an opaque cursor. Forward `--limit`/`--key` as the request's
      // `pagination` and surface the response cursor as `nextKey` — one wire call
      // per invocation; the caller loops on `nextKey` and sums the amounts for
      // the provider's full withdrawable total.
      const { id: providerUuid, pagination } = extractCursorPage(
        args,
        'provider-withdrawable',
        'provider-uuid',
      );
      const result = await billing.providerWithdrawable({
        providerUuid,
        pagination,
      });
      return {
        amounts: result.amounts,
        leaseCount: result.leaseCount,
        ...nextKeyField(result.pagination?.nextKey),
      };
    }

    // manifest-ledger v2.5.0 settles billing per stream: one stream per
    // (provider, tenant, denom). A chain before it has no such query and its
    // failure passes through unchanged.
    case 'streams-by-provider': {
      const { id: providerUuid, pagination } = extractCursorPage(
        args,
        'streams-by-provider',
        'provider-uuid',
      );
      const result = await billing.streamsByProvider({
        providerUuid,
        pagination,
      });
      return {
        streams: result.streams,
        ...nextKeyField(result.pagination?.nextKey),
      };
    }

    case 'streams-by-tenant': {
      const { id: tenant, pagination } = extractCursorPage(
        args,
        'streams-by-tenant',
        'tenant-address',
      );
      const result = await billing.streamsByTenant({ tenant, pagination });
      return {
        streams: result.streams,
        ...nextKeyField(result.pagination?.nextKey),
      };
    }

    case 'credit-estimate': {
      requireArgs(args, 1, ['tenant-address'], 'billing credit-estimate');
      const [tenant] = args;
      const result = await billing.creditEstimate({ tenant });
      return { estimate: result };
    }

    case 'lease-by-custom-domain': {
      requireArgs(args, 1, ['custom-domain'], 'billing lease-by-custom-domain');
      const [rawCustomDomain] = args;
      // Trim once and reuse: the MCP tool layer (lease/index.ts) and the tx
      // builder both canonicalize on the trimmed value, so a generic
      // `cosmos_query billing lease-by-custom-domain "  app.example.com  "`
      // call would otherwise reach the chain with the surrounding whitespace
      // and fail format validation, despite passing the empty-check below.
      const customDomain = (rawCustomDomain ?? '').trim();
      if (customDomain === '') {
        throw new ManifestMCPError(
          ManifestMCPErrorCode.INVALID_CONFIG,
          'billing lease-by-custom-domain: <custom-domain> cannot be empty.',
        );
      }
      const result = await billing.leaseByCustomDomain({ customDomain });
      return { lease: result.lease, serviceName: result.serviceName };
    }

    default:
      throwUnsupportedSubcommand('query', 'billing', subcommand);
  }
}
