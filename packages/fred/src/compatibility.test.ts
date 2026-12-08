import {
  ManifestMCPError,
  ManifestMCPErrorCode,
} from '@manifest-network/manifest-mcp-core';
import { describe, expect, it } from 'vitest';
import { assertFredCompatibilityEnvUnused } from './compatibility.js';

function refusal(value: string): unknown {
  try {
    assertFredCompatibilityEnvUnused(value);
  } catch (err) {
    return err;
  }
  return undefined;
}

describe('MANIFEST_FRED_COMPATIBILITY startup check', () => {
  it.each([
    ['unset', undefined],
    ['the current mode', 'pr240'],
    ['the current mode with surrounding whitespace', ' pr240\n'],
    ['a provider map of current modes', '{"https://fred.example/":"pr240"}'],
    [
      'a multi-provider map of current modes',
      '{"https://a.example":"pr240","https://b.example/api":"pr240"}',
    ],
    // Selects nothing, exactly like leaving the variable unset.
    ['an empty provider map', '{}'],
  ])('accepts %s', (_name, value) => {
    expect(() => assertFredCompatibilityEnvUnused(value)).not.toThrow();
  });

  it.each([
    ['the removed mode', 'v0.13'],
    ['the removed mode with whitespace', ' v0.13 '],
    [
      'a provider map selecting the removed mode',
      '{"https://a.example":"v0.13"}',
    ],
    [
      'a mixed provider map',
      '{"https://a.example":"pr240","https://b.example":"v0.13"}',
    ],
    ['an unknown mode', 'latest'],
    ['a map with an unknown mode', '{"https://a.example":"latest"}'],
    ['an empty value', ''],
    ['malformed JSON', '{'],
    ['a JSON null', 'null'],
    ['a JSON array', '["pr240"]'],
    ['a JSON string', '"pr240"'],
    ['a different spelling of the current mode', 'PR240'],
  ])('refuses %s', (_name, value) => {
    const err = refusal(value);
    expect(err).toBeInstanceOf(ManifestMCPError);
    expect((err as ManifestMCPError).code).toBe(
      ManifestMCPErrorCode.INVALID_CONFIG,
    );
    expect((err as ManifestMCPError).message).toContain(
      'Fred v0.13 support was removed',
    );
    expect((err as ManifestMCPError).message).toContain(
      'Unset MANIFEST_FRED_COMPATIBILITY',
    );
  });

  it('does not echo the configured value, which can carry provider credentials', () => {
    const err = refusal('{"https://user:hunter2@fred.example":"v0.13"}');
    expect((err as ManifestMCPError).message).not.toContain('hunter2');
    expect((err as ManifestMCPError).message).not.toContain('fred.example');
  });
});
