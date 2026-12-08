import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MOUNT_PATH = '/mnt/fred-xfs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

/**
 * The consensus version of every module under the ledger's `x/`, or undefined
 * when the submodule is not checked out. The devnet starts the pinned binary
 * on whatever chain data its volume holds and never runs a scheduled upgrade,
 * so a store migration (x/billing 2 -> 3 creates the settlement streams) never
 * runs there. These versions are what e2e/scripts/init_chain.sh records in new
 * chain data and requires of existing chain data.
 */
export function ledgerConsensusVersions(ledgerDirectory) {
  let modules;
  try {
    modules = readdirSync(join(ledgerDirectory, 'x'), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const versions = {};
  for (const entry of modules) {
    if (!entry.isDirectory()) continue;
    const source = readFileSync(
      join(ledgerDirectory, 'x', entry.name, 'module.go'),
      'utf8',
    );
    const declared = source.match(/^\s*ConsensusVersion\s*=\s*(\d+)\s*$/m);
    if (!declared)
      throw new Error(
        `Cannot read the consensus version of ledger module ${entry.name}`,
      );
    versions[entry.name] = Number(declared[1]);
  }
  return versions;
}

/** `billing-3,manifest-1,sku-1`: the form init_chain.sh declares and records. */
export function chainStateVersion(versions) {
  return Object.keys(versions)
    .sort()
    .map((name) => `${name}-${versions[name]}`)
    .join(',');
}

/** The CHAIN_STATE_VERSION assignment of init_chain.sh, comments excluded. */
export function declaredChainStateVersion(script) {
  return script.match(/^CHAIN_STATE_VERSION='([^']*)'$/m)?.[1];
}

export function validateChainStateVersion(declared, versions) {
  if (!versions)
    return [
      'submodules/manifest-ledger is not checked out; run git submodule update --init --recursive.',
    ];
  const required = chainStateVersion(versions);
  if (declared === required) return [];
  return [
    `e2e/scripts/init_chain.sh declares CHAIN_STATE_VERSION '${declared ?? 'missing'}', but the pinned manifest-ledger needs '${required}'. Update the declaration with the ledger pin, so that chain data written before it is refused instead of reopened without its migration.`,
  ];
}

/** Pure validation used by the read-only preflight and its negative controls. */
export function validateE2EEnvironment({
  platform,
  mount,
  quotaState,
  dockerHost,
  dockerAPIVersion,
}) {
  const errors = [];
  if (platform !== 'linux')
    errors.push('Run the full E2E suite inside a Linux VM or Linux host.');
  if (mount?.target !== MOUNT_PATH || mount?.fstype !== 'xfs') {
    errors.push(
      `${MOUNT_PATH} must be a dedicated XFS mount on the Docker host.`,
    );
  }
  const options = mount?.options?.split(',') ?? [];
  if (
    !options.includes('rw') ||
    !options.some((option) => option === 'prjquota' || option === 'pquota')
  ) {
    errors.push(
      'The XFS mount must be read-write with project quotas (prjquota/pquota).',
    );
  }
  if (
    !quotaState?.match(/Accounting:\s+ON/) ||
    !quotaState?.match(/Enforcement:\s+ON/)
  ) {
    errors.push(
      'xfs_quota must report project Accounting: ON and Enforcement: ON.',
    );
  }
  if (dockerHost !== 'unix:///var/run/docker.sock') {
    errors.push(
      'Use the local Linux Docker daemon at unix:///var/run/docker.sock; the backend requires host-identical bind paths.',
    );
  }
  const api = /^(\d+)\.(\d+)$/.exec(dockerAPIVersion ?? '');
  if (
    !api ||
    Number(api[1]) < 1 ||
    (Number(api[1]) === 1 && Number(api[2]) < 49)
  ) {
    errors.push(
      `Fred requires Docker Engine 28.1+ (server API 1.49+); found ${dockerAPIVersion || 'unknown'}.`,
    );
  }
  return errors;
}

/** Docker gives an explicit context precedence over DOCKER_HOST. */
export function resolveDockerHost(env, inspectContext) {
  if (env.DOCKER_CONTEXT) return inspectContext(env.DOCKER_CONTEXT);
  if (env.DOCKER_HOST) return env.DOCKER_HOST;
  return inspectContext();
}

export function checkE2EEnvironment() {
  const read = (command, args) =>
    execFileSync(command, args, {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const errors = [];
  let mount;
  let quotaState;
  let dockerHost;
  let dockerAPIVersion;
  for (const probe of [
    () => {
      mount = JSON.parse(
        read('findmnt', [
          '--json',
          '--mountpoint',
          MOUNT_PATH,
          '--output',
          'TARGET,FSTYPE,OPTIONS',
        ]),
      ).filesystems?.[0];
    },
    () => {
      quotaState = read('xfs_quota', ['-x', '-c', 'state -p', MOUNT_PATH]);
    },
    () => {
      dockerHost = resolveDockerHost(process.env, (context) =>
        JSON.parse(
          read('docker', [
            'context',
            'inspect',
            '--format',
            '{{json .Endpoints.docker.Host}}',
            ...(context ? [context] : []),
          ]),
        ),
      );
      dockerAPIVersion = read('docker', [
        'version',
        '--format',
        '{{.Server.APIVersion}}',
      ]).trim();
    },
  ]) {
    try {
      probe();
    } catch (error) {
      errors.push(
        `Read-only environment probe failed: ${error.message.split('\n')[0]}`,
      );
    }
  }
  let chainState;
  try {
    chainState = validateChainStateVersion(
      declaredChainStateVersion(
        readFileSync(join(repoRoot, 'e2e/scripts/init_chain.sh'), 'utf8'),
      ),
      ledgerConsensusVersions(join(repoRoot, 'submodules/manifest-ledger')),
    );
  } catch (error) {
    chainState = [`Chain state version check failed: ${error.message}`];
  }
  return [
    ...errors,
    ...validateE2EEnvironment({
      platform: process.platform,
      mount,
      quotaState,
      dockerHost,
      dockerAPIVersion,
    }),
    ...chainState,
  ];
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const errors = checkE2EEnvironment();
  if (errors.length) {
    process.stderr.write(
      `${errors.map((error) => `- ${error}`).join('\n')}\nFollow docs/e2e-setup.md before starting Compose. No changes were made.\n`,
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(
      'E2E environment is ready: local Linux Docker and writable XFS project quotas.\n',
    );
  }
}
