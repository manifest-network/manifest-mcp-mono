import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  chainStateVersion,
  declaredChainStateVersion,
  ledgerConsensusVersions,
  resolveDockerHost,
  validateChainStateVersion,
  validateE2EEnvironment,
} from './check-e2e-env.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const initChainPath = join(repoRoot, 'e2e/scripts/init_chain.sh');
const initChain = readFileSync(initChainPath, 'utf8');

const ready = {
  platform: 'linux',
  mount: {
    target: '/mnt/fred-xfs',
    fstype: 'xfs',
    options: 'rw,relatime,prjquota',
  },
  quotaState: 'Project quota state\n  Accounting: ON\n  Enforcement: ON\n',
  dockerHost: 'unix:///var/run/docker.sock',
  dockerAPIVersion: '1.49',
};

test('accepts the documented Linux XFS setup and quota option alias', () => {
  assert.deepEqual(validateE2EEnvironment(ready), []);
  assert.deepEqual(
    validateE2EEnvironment({
      ...ready,
      mount: { ...ready.mount, options: 'rw,pquota' },
    }),
    [],
  );
});

test('requires the Docker API floor for immutable platform image admission', () => {
  for (const dockerAPIVersion of ['1.49', '1.52', '1.100', '2.0']) {
    assert.deepEqual(
      validateE2EEnvironment({ ...ready, dockerAPIVersion }),
      [],
    );
  }
  for (const dockerAPIVersion of [
    undefined,
    '',
    'invalid',
    '0.99',
    '1.9',
    '1.48',
  ]) {
    assert.ok(
      validateE2EEnvironment({ ...ready, dockerAPIVersion }).some((error) =>
        error.includes('server API 1.49+'),
      ),
    );
  }
});

test('rejects directory/parent mount, wrong filesystem, inactive quotas and remote Docker', () => {
  for (const patch of [
    { platform: 'darwin' },
    { mount: undefined },
    { mount: { ...ready.mount, target: '/' } },
    { mount: { ...ready.mount, fstype: 'ext4' } },
    { mount: { ...ready.mount, options: 'rw,noquota' } },
    { mount: { ...ready.mount, options: 'ro,prjquota' } },
    { quotaState: 'Accounting: ON\nEnforcement: OFF' },
    { quotaState: 'Accounting: OFF\nEnforcement: ON' },
    { dockerHost: 'ssh://remote-host' },
  ])
    assert.ok(
      validateE2EEnvironment({ ...ready, ...patch }).length > 0,
      JSON.stringify(patch),
    );
});

test('explicit Docker context overrides a local DOCKER_HOST', () => {
  const endpoint = resolveDockerHost(
    { DOCKER_CONTEXT: 'remote', DOCKER_HOST: 'unix:///var/run/docker.sock' },
    (context) => {
      assert.equal(context, 'remote');
      return 'ssh://remote-host';
    },
  );
  assert.equal(endpoint, 'ssh://remote-host');
  assert.ok(
    validateE2EEnvironment({ ...ready, dockerHost: endpoint }).length > 0,
  );
  assert.equal(
    resolveDockerHost({ DOCKER_HOST: ready.dockerHost }, () => {
      assert.fail('no context lookup when only DOCKER_HOST is set');
    }),
    ready.dockerHost,
  );
  assert.equal(
    resolveDockerHost({}, (context) => {
      assert.equal(context, undefined);
      return ready.dockerHost;
    }),
    ready.dockerHost,
  );
});

// The devnet never runs a scheduled upgrade, so no module migration runs
// there: chain data written under an older manifest-ledger pin must not be
// reopened by a binary whose modules expect a newer store.
test('chain state version lists every ledger module consensus version, sorted', () => {
  assert.equal(
    chainStateVersion({ sku: 1, billing: 3, manifest: 1 }),
    'billing-3,manifest-1,sku-1',
  );
});

test('a ledger pin that raises a consensus version fails until init_chain.sh follows', () => {
  const declared = 'billing-3,manifest-1,sku-1';
  assert.deepEqual(
    validateChainStateVersion(declared, { billing: 3, manifest: 1, sku: 1 }),
    [],
  );
  for (const versions of [
    { billing: 4, manifest: 1, sku: 1 },
    { billing: 3, manifest: 1, sku: 2 },
    { billing: 3, manifest: 1, sku: 1, streams: 1 },
    { billing: 3, manifest: 1 },
  ]) {
    const errors = validateChainStateVersion(declared, versions);
    assert.equal(errors.length, 1, JSON.stringify(versions));
    assert.match(errors[0], /CHAIN_STATE_VERSION/);
    assert.ok(errors[0].includes(chainStateVersion(versions)));
  }
  assert.equal(validateChainStateVersion(undefined, { billing: 3 }).length, 1);
  assert.match(
    validateChainStateVersion(declared, undefined)[0],
    /git submodule update --init/,
  );
});

test('init_chain.sh declares one chain state version', () => {
  assert.match(
    declaredChainStateVersion(initChain),
    /^[a-z]+-\d+(,[a-z]+-\d+)*$/,
  );
  assert.equal(declaredChainStateVersion('echo no declaration'), undefined);
  assert.equal(
    declaredChainStateVersion("# CHAIN_STATE_VERSION='billing-9'\n"),
    undefined,
    'a commented-out declaration is not a declaration',
  );
});

test('consensus versions are read from each ledger module source', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-modules-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of [
    [
      'billing',
      '\t// ConsensusVersion = 9 in a comment\n\tConsensusVersion = 3\n',
    ],
    ['sku', 'const (\n\tConsensusVersion = 1\n)\n'],
  ]) {
    mkdirSync(join(directory, 'x', name), { recursive: true });
    writeFileSync(join(directory, 'x', name, 'module.go'), source);
  }
  assert.deepEqual(ledgerConsensusVersions(directory), { billing: 3, sku: 1 });
  // A module whose version cannot be read must not be skipped silently.
  mkdirSync(join(directory, 'x', 'manifest'));
  writeFileSync(join(directory, 'x', 'manifest', 'module.go'), 'package x\n');
  assert.throws(() => ledgerConsensusVersions(directory), /manifest/);
  assert.equal(ledgerConsensusVersions(join(directory, 'absent')), undefined);
});

test('the declared chain state version matches the pinned ledger', (t) => {
  const versions = ledgerConsensusVersions(
    join(repoRoot, 'submodules/manifest-ledger'),
  );
  // ci.yml does not check submodules out; every E2E job does, and runs the
  // same comparison through check-e2e-env.mjs before it starts the devnet.
  if (!versions) return t.skip('submodules/manifest-ledger is not checked out');
  assert.deepEqual(
    validateChainStateVersion(declaredChainStateVersion(initChain), versions),
    [],
  );
});

function chainFixture(t, marker) {
  const directory = mkdtempSync(join(tmpdir(), 'chain-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'home');
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config/genesis.json'), '{}');
  if (marker !== undefined)
    writeFileSync(join(home, 'devnet-chain-state-version'), marker);
  const log = join(directory, 'calls.log');
  const binary = join(directory, 'manifestd');
  writeFileSync(binary, `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o700 });
  const result = spawnSync('bash', [initChainPath], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME_DIR: home,
      BINARY: binary,
      SHARED_DIR: join(directory, 'shared'),
      DENOM: 'umfx',
      RPC: '26657',
    },
  });
  return { result, started: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

test('existing chain data without the current state version is refused before the node starts', (t) => {
  for (const marker of [undefined, '', 'billing-2,manifest-1,sku-1']) {
    const { result, started } = chainFixture(t, marker);
    assert.equal(result.status, 1, `marker ${JSON.stringify(marker)}`);
    assert.match(result.stderr, /docs\/e2e-setup\.md/);
    assert.match(result.stderr, /upgrade migration/);
    assert.equal(started, '', 'the node must not open the old state');
  }
});

test('existing chain data at the current state version restarts the node', (t) => {
  const { result, started } = chainFixture(
    t,
    `${declaredChainStateVersion(initChain)}\n`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(started, /^start --home=/);
});

test('a fresh chain records its state version only once initialization is complete', () => {
  const record = initChain.indexOf(
    'echo "$CHAIN_STATE_VERSION" > "$CHAIN_STATE_MARKER"',
  );
  assert.notEqual(record, -1);
  assert.equal(
    initChain.indexOf(
      'echo "$CHAIN_STATE_VERSION" > "$CHAIN_STATE_MARKER"',
      record + 1,
    ),
    -1,
    'the marker is written in one place',
  );
  assert.ok(record > initChain.indexOf('$BINARY init '));
  assert.ok(record > initChain.lastIndexOf('sed -i '));
  assert.ok(record < initChain.lastIndexOf('$BINARY start '));
});
