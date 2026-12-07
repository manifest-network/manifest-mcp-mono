import {
  ManifestMCPError,
  ManifestMCPErrorCode,
} from '@manifest-network/manifest-mcp-core';
import type { FredCompatibility } from './compatibility.js';
import {
  capProviderText,
  PROVIDER_TEXT_EXCERPT_CHARS,
  ProviderApiError,
  type ProviderApiErrorOptions,
} from './http/provider.js';
import {
  isIdempotencyKeyRequired,
  providerErrorReason,
} from './http/provider-error-reason.js';
import { resolveMaintenanceIdempotencyKey } from './maintenance.js';

interface MaintenanceCommand {
  readonly operation: 'restart' | 'update';
  readonly leaseUuid: string;
  readonly idempotencyKey?: string;
}

interface MaintenanceContext extends MaintenanceCommand {
  readonly outcome: 'unknown' | 'accepted';
}

/** Diagnostic formatting must not replace a command's recovery handle. */
function property(value: unknown, key: string): unknown {
  try {
    if (typeof value === 'object' && value !== null)
      return (value as Record<string, unknown>)[key];
  } catch {
    // Custom errors and callbacks may expose throwing diagnostic accessors.
  }
  return undefined;
}

function failureText(cause: unknown): string {
  if (typeof cause === 'string') return cause;
  const message = property(cause, 'message');
  return typeof message === 'string' ? message : 'Error details unavailable';
}

function errorDetails(cause: unknown): Record<string, unknown> {
  try {
    const details = property(cause, 'details');
    return typeof details === 'object' && details !== null
      ? { ...details }
      : {};
  } catch {
    return {};
  }
}

function manifestCode(
  cause: unknown,
  allowForeign = false,
): ManifestMCPErrorCode | undefined {
  try {
    if (
      !(cause instanceof ManifestMCPError) &&
      (!allowForeign || property(cause, 'name') !== 'ManifestMCPError')
    )
      return undefined;
    const code = property(cause, 'code');
    return Object.values(ManifestMCPErrorCode).includes(
      code as ManifestMCPErrorCode,
    )
      ? (code as ManifestMCPErrorCode)
      : undefined;
  } catch {
    // Even instanceof can invoke user code through a proxy's getPrototypeOf.
    return undefined;
  }
}

function timeoutError(cause: unknown): Error {
  try {
    if (typeof DOMException !== 'undefined' && cause instanceof DOMException)
      return new DOMException(failureText(cause), 'TimeoutError');
  } catch {
    // A non-native timeout reason can still retain its name and recovery context.
  }
  return Object.assign(new Error(failureText(cause)), { name: 'TimeoutError' });
}

function providerSnapshot(
  cause: unknown,
):
  | (ProviderApiErrorOptions & { status: number; error: ProviderApiError })
  | undefined {
  try {
    if (!ProviderApiError.isProviderApiError(cause)) return undefined;
    const status = property(cause, 'status');
    const kind = property(cause, 'kind');
    const retryAfterMs = property(cause, 'retryAfterMs');
    return {
      error: cause,
      status:
        typeof status === 'number' && Number.isFinite(status) ? status : 0,
      kind:
        typeof kind === 'string'
          ? (kind as ProviderApiErrorOptions['kind'])
          : undefined,
      retryAfterMs:
        typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
          ? retryAfterMs
          : undefined,
      details: errorDetails(cause),
    };
  } catch {
    return undefined;
  }
}

function commandDetails(
  cause: unknown,
  context: MaintenanceContext,
): Record<string, unknown> {
  const observed = providerSnapshot(cause);
  const providerReason = providerErrorReason(cause);
  return {
    ...errorDetails(cause),
    lease_uuid: context.leaseUuid,
    ...(context.idempotencyKey !== undefined && {
      idempotency_key: context.idempotencyKey,
    }),
    operation: context.operation,
    outcome: context.outcome,
    // An uncertain POST failure alone is not evidence of submission. Accepted
    // commands are known to have reached Fred even if the readiness wait fails.
    ...(context.outcome === 'accepted' && { sent: true }),
    ...(observed && {
      // Zero is ProviderApiError's local-error sentinel, never an HTTP status.
      ...(observed.status >= 100 &&
        observed.status <= 599 && {
          provider_status: observed.status,
        }),
      ...(observed.kind && { provider_error_kind: observed.kind }),
      ...(observed.retryAfterMs !== undefined && {
        retry_after_ms: observed.retryAfterMs,
      }),
    }),
    // Fred's definitive-answer code from its error body, e.g. maintenance_expired.
    ...(providerReason !== undefined && { provider_reason: providerReason }),
  };
}

interface DefinitiveAnswer {
  readonly summary: string;
  readonly nextStep: string;
}

/**
 * Recovery guidance for Fred's definitive maintenance answers (Fred PRs #242 and
 * #243), each identified by its exact status and body `reason`. Details keep
 * `outcome: 'unknown'` and the retry veto; `provider_reason` names the answer.
 *
 * - `410 maintenance_expired`: Fred settled the command without running it. Its
 *   key now names that settled refusal, so a new attempt needs a new key.
 * - `410 backend_storage_lost`: the lease's workload and data are gone.
 * - `429 maintenance_capacity_reserved`: Fred did not record the command, so the
 *   same command (and key) may be sent again once the tenant's pending work on
 *   another lease completes.
 *
 * `commandDetails` reports `provider_reason` for any well-formed reason; only
 * these exact status/reason pairs change the guidance.
 */
function definitiveAnswer(
  cause: unknown,
  context: MaintenanceContext,
): DefinitiveAnswer | undefined {
  const status = providerSnapshot(cause)?.status;
  const reason = providerErrorReason(cause);
  const { operation, leaseUuid, idempotencyKey } = context;
  const keyed = idempotencyKey !== undefined;
  if (status === 410 && reason === 'maintenance_expired') {
    return {
      summary: `The provider refused ${operation} for lease ${leaseUuid} because it is older than the newest maintenance command the provider has accepted for the lease. The command did not run${keyed ? '; do not reuse its key' : ''}.`,
      nextStep: `Check app_status and app_releases; if the ${operation} is still needed, submit it as a new command${keyed ? ' with a new idempotency key' : ''}.`,
    };
  }
  if (status === 410 && reason === 'backend_storage_lost') {
    return {
      summary: `The provider irrecoverably lost the storage holding lease ${leaseUuid}: the app and its data on this provider are gone, and the ${operation} did not run. The provider ends the lease on chain only in a later reconciliation sweep, so it can still be ACTIVE and billing.`,
      nextStep:
        'Do not retry restart, update, or restore for this lease. Deploy a new lease and restore your data from your own backups. While app_status still shows this lease ACTIVE, you can close it with close_lease (manifest-mcp-lease) instead of waiting for the provider.',
    };
  }
  if (status === 429 && reason === 'maintenance_capacity_reserved') {
    const retry = keyed
      ? `retry with idempotency_key ${idempotencyKey}${operation === 'update' ? ' and the exact same manifest payload' : ''}`
      : `send the ${operation} again`;
    // Fred refuses a new command on a lease with pending work as a 409 conflict
    // before the reserve check, so the pending work is on another lease.
    return {
      summary: `The provider did not record ${operation} for lease ${leaseUuid}: its shared maintenance capacity is nearly full, and it keeps the remainder for tenants without pending work, while you already have a restart or update pending on another of your leases on this provider.`,
      nextStep: `Wait until the pending maintenance on your other lease completes (check app_status for your other leases on this provider), then ${retry} with fresh provider authentication, backing off between attempts; Retry-After is only a lower bound.`,
    };
  }
  return undefined;
}

function retainCauseAndStack<T extends Error>(error: T, cause: unknown): T {
  Object.defineProperty(error, 'cause', {
    value: cause,
    configurable: true,
    enumerable: false,
  });
  const stack = property(cause, 'stack');
  if (typeof stack === 'string') error.stack = stack;
  return error;
}

function typedError(
  code: ManifestMCPErrorCode,
  message: string,
  details: Record<string, unknown>,
  cause: unknown,
): ManifestMCPError {
  return retainCauseAndStack(
    new ManifestMCPError(code, message, details),
    cause,
  );
}

/** Never promise command deduplication to a provider running the legacy contract. */
export function resolveMaintenanceCommandKey(
  compatibility: FredCompatibility,
  idempotencyKey?: string,
): string | undefined {
  if (compatibility === 'pr240')
    return resolveMaintenanceIdempotencyKey(idempotencyKey);
  if (idempotencyKey !== undefined) {
    throw new ManifestMCPError(
      ManifestMCPErrorCode.INVALID_ARGUMENT,
      'idempotencyKey requires fredCompatibility: "pr240"; Fred v0.13 does not support command deduplication.',
    );
  }
  return undefined;
}

function legacyMaintenanceError(
  cause: unknown,
  context: MaintenanceContext,
  code = ManifestMCPErrorCode.MAINTENANCE_REQUEST_FAILED,
): ManifestMCPError {
  const excerpt = capProviderText(
    failureText(cause),
    PROVIDER_TEXT_EXCERPT_CHARS,
  );
  // A PR #240 or newer provider refuses a keyless command before recording it.
  // The refusal does not say which Fred sent it, so the fix that works on every
  // such provider leads. The operator's tenant list existed only in Fred v0.14
  // (PR #243 through v0.14.3); Fred removed it afterwards (PR #312), where a
  // config that still sets it no longer loads.
  if (isIdempotencyKeyRequired(cause)) {
    const nextStep = `Configure this provider for PR #240 compatibility (the fredCompatibility option, or MANIFEST_FRED_COMPATIBILITY for the MCP servers) so each command carries an idempotency key, then send the ${context.operation} again. Only a provider still running Fred v0.14 has an alternative: its operator can list your address in maintenance_legacy_idempotency_tenants. Later Fred removed that list.`;
    return typedError(
      code,
      `The provider refused ${context.operation} for lease ${context.leaseUuid}: it requires an Idempotency-Key on every restart and update (the Fred PR #240 maintenance contract), which this client omits in v0.13 compatibility mode. The command did not run. ${nextStep} Cause: ${excerpt}`,
      { ...commandDetails(cause, context), next_step: nextStep },
      cause,
    );
  }
  const answer = definitiveAnswer(cause, context);
  if (answer !== undefined) {
    return typedError(
      code,
      `${answer.summary} ${answer.nextStep} Cause: ${excerpt}`,
      { ...commandDetails(cause, context), next_step: answer.nextStep },
      cause,
    );
  }
  const guidance =
    'Check app_status and app_releases before deliberately submitting another command. Fred v0.13 does not support command deduplication; do not automatically replay this request or close the lease to recover from this error.';
  return typedError(
    code,
    `The ${context.operation} outcome for lease ${context.leaseUuid} is unknown: it may or may not have been applied. ${guidance} Cause: ${excerpt}`,
    { ...commandDetails(cause, context), next_step: guidance },
    cause,
  );
}

/** Preserve the published legacy update-5xx verdict and other provider errors. */
export function legacyUpdateError(cause: unknown, leaseUuid: string): unknown {
  const observed = providerSnapshot(cause);
  return observed && observed.status >= 500 && observed.status <= 599
    ? legacyMaintenanceError(
        cause,
        { leaseUuid, operation: 'update', outcome: 'unknown' },
        ManifestMCPErrorCode.UPDATE_INDETERMINATE,
      )
    : cause;
}

/** Keep the low-level ProviderApiError API while vetoing automatic command replay. */
export function maintenanceRequestError(
  cause: unknown,
  leaseUuid: string,
  idempotencyKey: string | undefined,
  operation: 'restart' | 'update',
): ProviderApiError {
  const observed = providerSnapshot(cause);
  const context = {
    leaseUuid,
    ...(idempotencyKey !== undefined && { idempotencyKey }),
    operation,
    outcome: 'unknown' as const,
  };
  const operationError =
    idempotencyKey === undefined
      ? legacyMaintenanceError(cause, context)
      : maintenanceError(cause, { ...context, idempotencyKey });
  const enriched = new ProviderApiError(
    observed?.status ?? 0,
    failureText(cause),
    {
      kind: observed?.kind,
      retryAfterMs: observed?.retryAfterMs,
      details: operationError.details,
    },
  );
  return retainCauseAndStack(enriched, operationError);
}

/** POST errors describe the logical command, including any earlier exact-key attempt. */
export function maintenanceError(
  cause: unknown,
  context: MaintenanceContext & { readonly idempotencyKey: string },
): ManifestMCPError {
  const { operation, leaseUuid, idempotencyKey } = context;
  // Raw helpers already minted this typed diagnostic. Expose it directly rather
  // than wrapping the same request for a third time at the high-level boundary.
  // Only inspect that cause after its outer command context establishes ownership;
  // an original transport/body failure's diagnostic cause cannot be reused.
  const outerDetails = errorDetails(cause);
  const prior =
    outerDetails.lease_uuid === leaseUuid &&
    outerDetails.idempotency_key === idempotencyKey &&
    outerDetails.operation === operation &&
    outerDetails.outcome === context.outcome
      ? property(cause, 'cause')
      : undefined;
  const priorDetails = errorDetails(prior);
  const priorCode = manifestCode(prior);
  if (
    (priorCode === ManifestMCPErrorCode.MAINTENANCE_REQUEST_FAILED ||
      priorCode === ManifestMCPErrorCode.UPDATE_INDETERMINATE ||
      priorCode === ManifestMCPErrorCode.RESTART_INDETERMINATE) &&
    priorDetails.lease_uuid === leaseUuid &&
    priorDetails.idempotency_key === idempotencyKey &&
    priorDetails.operation === operation &&
    priorDetails.outcome === context.outcome
  )
    return prior as ManifestMCPError;

  const answer = definitiveAnswer(cause, context);
  if (answer !== undefined) {
    return typedError(
      ManifestMCPErrorCode.MAINTENANCE_REQUEST_FAILED,
      `${answer.summary} ${answer.nextStep} Command idempotency_key: ${idempotencyKey}. Cause: ${capProviderText(failureText(cause), PROVIDER_TEXT_EXCERPT_CHARS)}`,
      { ...commandDetails(cause, context), next_step: answer.nextStep },
      cause,
    );
  }

  const observed = providerSnapshot(cause);
  const requestFailure =
    observed !== undefined && observed.status >= 400 && observed.status < 500;
  const code = requestFailure
    ? ManifestMCPErrorCode.MAINTENANCE_REQUEST_FAILED
    : operation === 'update'
      ? ManifestMCPErrorCode.UPDATE_INDETERMINATE
      : ManifestMCPErrorCode.RESTART_INDETERMINATE;
  const summary = requestFailure
    ? `The provider returned HTTP ${observed.status} for ${operation} on lease ${leaseUuid}. This response does not establish the outcome of an earlier attempt with the same command key. Reconcile app_status and app_releases before submitting a new command.`
    : `The ${operation} outcome for lease ${leaseUuid} is unknown: it may or may not have been applied, and the provider may retain a pending command that executes later. Check app_status and app_releases; do not close the lease to recover from this error.`;
  const guidance =
    (observed?.status === 401
      ? ' Refresh provider authentication before an exact retry.'
      : '') +
    ` Command idempotency_key: ${idempotencyKey}. For an exact retry, reuse this key` +
    (operation === 'update' ? ' and the exact same manifest payload' : '') +
    '; mint a fresh authentication token for each HTTP attempt. A new key starts a new command and can conflict with pending work.';
  return typedError(
    code,
    `${summary}${guidance} Cause: ${capProviderText(failureText(cause), PROVIDER_TEXT_EXCERPT_CHARS)}`,
    commandDetails(cause, context),
    cause,
  );
}

/** Enrich a failed wait without replacing the readiness or operational verdict. */
export function maintenanceWaitError(
  cause: unknown,
  context: MaintenanceCommand & {
    readonly signal?: AbortSignal;
    readonly callerSignals: ReadonlyArray<AbortSignal | undefined>;
  },
): Error {
  const interrupted =
    context.signal?.aborted && Object.is(cause, context.signal.reason);
  const deadline = interrupted && property(cause, 'name') === 'TimeoutError';
  const details = {
    readiness: 'unconfirmed',
    ...commandDetails(cause, { ...context, outcome: 'accepted' }),
    ...(deadline && { reason: 'deadline' }),
  };
  // Legacy calls have no command key for structural retry vetoes across core
  // package copies. Retain a typed marker even when preserving another public
  // error code; its cause still points to the original operational failure.
  const operationalCause =
    context.idempotencyKey === undefined
      ? typedError(
          ManifestMCPErrorCode.MAINTENANCE_WAIT_FAILED,
          capProviderText(failureText(cause)),
          details,
          cause,
        )
      : cause;
  const cancelled =
    interrupted &&
    !deadline &&
    context.callerSignals.some(
      (signal) => signal?.aborted && Object.is(cause, signal.reason),
    );
  if (cancelled) {
    return typedError(
      ManifestMCPErrorCode.OPERATION_CANCELLED,
      `The provider accepted ${context.operation} for lease ${context.leaseUuid}, but waiting for readiness was cancelled. Cancellation does not revoke the command; check app_status or wait_for_app_ready. Cause: ${failureText(cause)}`,
      details,
      operationalCause,
    );
  }

  // Rebuild foreign-core operational errors locally so typed SDK/MCP consumers
  // retain their code. Raw POST reuse above still requires a local instance.
  const operationalCode = manifestCode(cause, true);
  if (operationalCode !== undefined) {
    return typedError(
      operationalCode,
      failureText(cause),
      details,
      operationalCause,
    );
  }

  const marker = typedError(
    ManifestMCPErrorCode.MAINTENANCE_WAIT_FAILED,
    capProviderText(failureText(cause)),
    details,
    cause,
  );
  const observed = providerSnapshot(cause);
  if (observed) {
    try {
      // The public readiness subclasses override withContext, retaining their
      // reason/state/timing fields and instanceof contract. Their context type
      // predates maintenance, so merge the full details on the new instance too.
      const enriched = observed.error.withContext({
        providerUuid: observed.details?.provider_uuid,
        providerUrl: observed.details?.provider_url,
        ...details,
      });
      Object.defineProperty(enriched, 'details', {
        value: details,
        configurable: true,
        enumerable: true,
      });
      return retainCauseAndStack(enriched, marker);
    } catch {
      // A custom branded error may have unreadable diagnostics or enrichment.
      // The typed fallback still carries the accepted command's recovery handle.
      return marker;
    }
  }

  if (deadline) {
    const enriched = timeoutError(cause);
    Object.defineProperty(enriched, 'details', {
      value: details,
      configurable: true,
      enumerable: true,
    });
    return retainCauseAndStack(enriched, marker);
  }
  return marker;
}
