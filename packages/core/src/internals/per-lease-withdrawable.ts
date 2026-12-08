import { ManifestMCPError, ManifestMCPErrorCode } from '../types.js';
import { isUnimplementedError } from './classify-query-error.js';

/**
 * What both per-lease withdrawable reads report on a chain that settles billing
 * per stream.
 *
 * Up to manifest-ledger v2.4.0 every ACTIVE lease accrued on its own, and
 * `Query/WithdrawableAmount` answered for one lease. From v2.5.0 accrual belongs
 * to a stream, one per provider, tenant and denom, so a lease has no
 * withdrawable amount of its own. The chain keeps the method registered and
 * answers it with gRPC Unimplemented.
 *
 * The answer is permanent for that chain, hence `UNSUPPORTED_QUERY`, which the
 * retry policy never retries. It is not an absence: reporting it as "no such
 * lease" would tell a provider that an ACTIVE lease has nothing to pay.
 */
const PER_LEASE_WITHDRAWABLE_UNSUPPORTED =
  "This chain does not report a withdrawable amount for a single lease: from manifest-ledger v2.5.0 billing settles per stream, one stream per provider, tenant and denom. Query the provider's total instead: `billing provider-withdrawable <provider-uuid>` through cosmos_query, or `client.query.liftedinit.billing.v1.providerWithdrawable` through the SDK.";

/**
 * Rethrow `error` from a per-lease withdrawable read: as the readable
 * `UNSUPPORTED_QUERY` above when the chain answered Unimplemented, unchanged
 * otherwise.
 */
export function rethrowPerLeaseWithdrawableError(error: unknown): never {
  if (!isUnimplementedError(error)) throw error;
  throw new ManifestMCPError(
    ManifestMCPErrorCode.UNSUPPORTED_QUERY,
    PER_LEASE_WITHDRAWABLE_UNSUPPORTED,
    { replacement: 'provider-withdrawable' },
  );
}
