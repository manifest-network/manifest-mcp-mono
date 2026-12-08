import { readFileSync } from 'node:fs';
import { cosmosTx } from '@manifest-network/manifest-mcp-core';
import {
  buildManifestPreview,
  deployApp as fredDeployApp,
} from '@manifest-network/manifest-mcp-fred';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deployApp } from './deploy-app.js';
import type { DeployAppOptions, Plan, ProgressEvent } from './types.js';

vi.mock('@manifest-network/manifest-mcp-core', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@manifest-network/manifest-mcp-core')
  >()),
  resolveSku: vi.fn(
    async (_ctx: unknown, input: { providerUuid?: string }) => ({
      skuUuid: 'sku-fixture',
      providerUuid: input.providerUuid ?? 'provider-fixture',
      name: 'small',
      active: true,
      price: { amount: '1000', denom: 'umfx' },
      billingUnit: 'hour',
    }),
  ),
  cosmosEstimateFee: vi.fn(async () => ({
    module: 'billing',
    subcommand: 'create-lease',
    gasEstimate: '142000',
    fee: { amount: [{ denom: 'umfx', amount: '2300' }], gas: '142000' },
  })),
  cosmosTx: vi.fn(async () => {
    throw new Error('test broadcast boundary');
  }),
}));

vi.mock('@manifest-network/manifest-mcp-fred', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@manifest-network/manifest-mcp-fred')
    >();
  return {
    ...actual,
    buildManifestPreview: vi.fn(actual.buildManifestPreview),
    deployApp: vi.fn(actual.deployApp),
    checkDeploymentReadiness: vi.fn(async () =>
      JSON.parse(
        readFileSync(
          new URL(
            '../__fixtures__/skills/deploy-app/01-fast-path-active/input/readiness-response.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    ),
  };
});

/** Admitted by Fred v0.13, refused by Fred v0.14: a Compose label and a multi-colon user. */
const refusedSpec = {
  image: 'nginx',
  port: 80,
  size: 'small',
  labels: { 'com.docker.compose.project': 'tenant' },
  user: 'a:b:c',
};
const admittedSpec = { image: 'nginx', port: 80, size: 'small' };

function options(): DeployAppOptions {
  return {
    clientManager: {
      getAddress: vi.fn(async () => 'manifest1deadbeef'),
      acquireRateLimit: vi.fn(async () => {}),
      getConfig: vi.fn(() => ({
        chainId: 'manifest-ledger-testnet-1',
        gasPrice: '1umfx',
      })),
      getQueryClient: vi.fn(async () => ({
        liftedinit: {
          sku: {
            v1: {
              provider: vi.fn(async () => ({
                provider: { apiUrl: 'https://provider.example.com' },
              })),
            },
          },
        },
      })),
    } as unknown as DeployAppOptions['clientManager'],
    walletProvider: {
      getAddress: vi.fn(async () => 'manifest1deadbeef'),
      getSigner: vi.fn(async () => ({}) as never),
      signArbitrary: vi.fn(async () => ({
        pub_key: { type: 'tendermint/PubKeySecp256k1', value: 'base64==' },
        signature: 'sig==',
      })),
    },
  };
}

// The orchestrator previews with fred's real validator and deploys through fred's
// real deployApp, so the plan a user confirms and the manifest fred admits cannot
// disagree. Only the chain broadcast is replaced, by a boundary that throws.
describe('orchestrated manifest validation at the real deployment boundary', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lets an admitted manifest reach the create-lease broadcast', async () => {
    await expect(
      deployApp(admittedSpec, { onConfirm: async () => 'yes' }, options()),
    ).rejects.toThrow('test broadcast boundary');
    expect(cosmosTx).toHaveBeenCalledTimes(1);
  });

  it('rejects a refused manifest before the credit-reserving create-lease', async () => {
    await expect(
      deployApp(refusedSpec, { onConfirm: async () => 'yes' }, options()),
    ).rejects.toThrow(/Invalid manifest/);
    expect(fredDeployApp).toHaveBeenCalledTimes(1);
    expect(cosmosTx).not.toHaveBeenCalled();
  });

  it('revalidates the preview after every plan edit', async () => {
    const plans: Plan[] = [];
    await expect(
      deployApp(
        admittedSpec,
        {
          onPlan: async (plan) => {
            plans.push(plan);
            return plans.length === 1
              ? { kind: 'replace_spec', spec: refusedSpec }
              : 'cancel';
          },
        },
        options(),
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(buildManifestPreview).toHaveBeenCalledTimes(2);
    expect(plans.map((plan) => plan.manifestValidation?.valid)).toEqual([
      true,
      false,
    ]);
    expect(fredDeployApp).not.toHaveBeenCalled();
    expect(cosmosTx).not.toHaveBeenCalled();
  });

  it('shows the invalid result before any confirmation or deployment', async () => {
    const events: ProgressEvent[] = [];
    const onConfirm = vi.fn(async () => 'yes' as const);
    const onPlan = vi.fn(async (plan: Plan) => {
      expect(plan.manifestValidation?.valid).toBe(false);
      expect(plan.manifestValidation?.errors.join(' ')).toContain(
        'com.docker.compose.',
      );
      return 'cancel' as const;
    });
    await expect(
      deployApp(
        refusedSpec,
        { onPlan, onConfirm, onProgress: (event) => events.push(event) },
        options(),
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(onPlan).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(fredDeployApp).not.toHaveBeenCalled();
    expect(cosmosTx).not.toHaveBeenCalled();
    const rendered = events.find(
      (event) => event.kind === 'deployment_plan_rendered',
    );
    expect(rendered?.kind).toBe('deployment_plan_rendered');
    if (rendered?.kind === 'deployment_plan_rendered') {
      expect(rendered.block.text).toContain(
        'Fred manifest validation:  INVALID',
      );
      expect(rendered.block.text).toContain('com.docker.compose.');
    }
  });
});
