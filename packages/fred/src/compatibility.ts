import {
  ManifestMCPError,
  ManifestMCPErrorCode,
} from '@manifest-network/manifest-mcp-core';

/** The environment variable that selected a provider protocol before Fred v0.13 support was removed. */
const FRED_COMPATIBILITY_ENV = 'MANIFEST_FRED_COMPATIBILITY';

/** The only mode the removed selector still tolerates: the Fred v0.14 contract every client now uses. */
const CURRENT_MODE = 'pr240';

function selectsOnlyCurrentContract(value: string): boolean {
  if (value === CURRENT_MODE) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false;
  }
  return (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every((mode) => mode === CURRENT_MODE)
  );
}

/**
 * Startup check for the MCP servers. `MANIFEST_FRED_COMPATIBILITY` used to select
 * the Fred v0.13 protocol (keyless restart/update, laxer manifest rules) globally
 * or per provider URL. The client now always speaks the Fred v0.14 contract, so a
 * value that asked for it (`pr240`, or a JSON provider map whose values are all
 * `pr240`) changes nothing and is accepted. Every other value is refused: an
 * operator who configured v0.13 for a provider must learn at startup that the
 * provider will receive the other protocol, not discover it from a failed command.
 *
 * The value is never echoed: a provider URL map can carry credentials.
 */
export function assertFredCompatibilityEnvUnused(
  environment: string | undefined,
): void {
  if (environment === undefined) return;
  if (selectsOnlyCurrentContract(environment.trim())) return;
  throw new ManifestMCPError(
    ManifestMCPErrorCode.INVALID_CONFIG,
    `${FRED_COMPATIBILITY_ENV} selects a Fred compatibility mode that no longer exists: Fred v0.13 support was removed and every provider is addressed with the Fred v0.14 contract. Unset ${FRED_COMPATIBILITY_ENV}.`,
  );
}
