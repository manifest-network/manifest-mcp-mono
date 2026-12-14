import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The devnet never runs a scheduled upgrade, so no module migration runs
// there: chain data must only ever be reopened by the stack and ledger version
// that wrote it. The chain image records its modules' consensus versions when
// it is built, and init_chain.sh compares that record with the chain data's.

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const initChainPath = join(repoRoot, 'e2e/scripts/init_chain.sh');
const initChain = readFileSync(initChainPath, 'utf8');
const dockerfile = readFileSync(
  join(repoRoot, 'e2e/docker/manifest-ledger/Dockerfile'),
  'utf8',
);

/** The Dockerfile instruction that writes the record, as its shell receives it. */
function recordInstruction() {
  const start = dockerfile.indexOf('RUN for module in x/*/module.go');
  assert.notEqual(start, -1);
  return dockerfile
    .slice(start + 'RUN '.length, dockerfile.indexOf('\n\n', start))
    .replace(/\\\n/g, '');
}

/** Run the instruction on module sources, with the Dockerfile's shell options. */
function record(t, modules) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-modules-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'build'));
  for (const [name, source] of Object.entries(modules)) {
    mkdirSync(join(directory, 'x', name), { recursive: true });
    writeFileSync(join(directory, 'x', name, 'module.go'), source);
  }
  const result = spawnSync(
    'bash',
    ['-ecuo', 'pipefail', recordInstruction()],
    { cwd: directory, encoding: 'utf8' },
  );
  const file = join(directory, 'build/chain-state-version');
  return {
    status: result.status,
    stderr: result.stderr,
    recorded: existsSync(file) ? readFileSync(file, 'utf8') : '',
  };
}

test('the Dockerfile runs the record instruction under pipefail', () => {
  assert.match(dockerfile, /^SHELL \["\/bin\/sh", "-ecuxo", "pipefail"\]$/m);
});

test('the image records every ledger module consensus version, sorted', (t) => {
  const { status, stderr, recorded } = record(t, {
    sku: 'const (\n\tConsensusVersion = 1\n)\n',
    billing:
      '\t// ConsensusVersion = 9 in a comment\n\tConsensusVersion = 3\n' +
      'func (am AppModule) ConsensusVersion() uint64 {\n\treturn ConsensusVersion\n}\n',
    manifest: '\tConsensusVersion   =   1  \n',
  });
  assert.equal(status, 0, stderr);
  assert.equal(recorded.trim(), 'billing-3,manifest-1,sku-1');
});

test('a module whose consensus version cannot be read fails the image build', (t) => {
  for (const [label, modules] of [
    ['no declaration', { billing: 'ConsensusVersion = 3\n', sku: 'package sku\n' }],
    [
      'two declarations',
      { billing: 'ConsensusVersion = 3\nConsensusVersion = 4\n' },
    ],
    ['no module', {}],
  ]) {
    const { status } = record(t, modules);
    assert.notEqual(status, 0, label);
  }
});

test('the record instruction reads the pinned ledger', (t) => {
  const modulesDirectory = join(repoRoot, 'submodules/manifest-ledger/x');
  // ci.yml does not check submodules out; every E2E job builds the image.
  if (!existsSync(modulesDirectory))
    return t.skip('submodules/manifest-ledger is not checked out');
  const modules = {};
  for (const entry of readdirSync(modulesDirectory, { withFileTypes: true })) {
    const source = join(modulesDirectory, entry.name, 'module.go');
    if (entry.isDirectory() && existsSync(source))
      modules[entry.name] = readFileSync(source, 'utf8');
  }
  const { status, stderr, recorded } = record(t, modules);
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    recorded
      .trim()
      .split(',')
      .map((entry) => entry.replace(/-\d+$/, '')),
    Object.keys(modules).sort(),
  );
  assert.match(recorded, /(^|,)billing-\d+(,|$)/m);
});

test('the runtime image carries the record where init_chain.sh reads it', () => {
  const copy =
    'COPY --from=go-builder /code/build/chain-state-version /usr/local/share/chain-state-version';
  assert.ok(dockerfile.includes(copy));
  assert.ok(
    dockerfile.indexOf('make build') <
      dockerfile.indexOf('RUN for module in x/*/module.go'),
    'the record is written into the build output directory',
  );
  assert.ok(
    initChain.includes(
      'CHAIN_STATE_VERSION_FILE=${CHAIN_STATE_VERSION_FILE:-/usr/local/share/chain-state-version}',
    ),
  );
});

function chainFixture(
  t,
  { marker, image = 'billing-3,manifest-1,sku-1\n', stack = 'next', genesis = true },
) {
  const directory = mkdtempSync(join(tmpdir(), 'chain-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'home');
  mkdirSync(join(home, 'config'), { recursive: true });
  if (genesis) writeFileSync(join(home, 'config/genesis.json'), '{}');
  if (marker !== undefined)
    writeFileSync(join(home, 'devnet-chain-state-version'), marker);
  const versionFile = join(directory, 'chain-state-version');
  if (image !== null) writeFileSync(versionFile, image);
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
      CHAIN_STATE_VERSION_FILE: versionFile,
      ...(stack !== null && { DEVNET_STACK: stack }),
      DENOM: 'umfx',
      RPC: '26657',
    },
  });
  return { result, started: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

test('chain data written by another stack or ledger version is refused before the node starts', (t) => {
  for (const marker of [
    undefined,
    '',
    // manifest-ledger v2.4.0 chain data under the v2.5.0 binary: the missed
    // x/billing 2 -> 3 migration.
    'next billing-2,manifest-1,sku-1',
    // The other stack, even at the same consensus versions.
    'production billing-3,manifest-1,sku-1',
    // A record without its stack.
    'billing-3,manifest-1,sku-1',
  ]) {
    const { result, started } = chainFixture(t, { marker });
    assert.equal(result.status, 1, `marker ${JSON.stringify(marker)}`);
    assert.match(result.stderr, /docs\/e2e-setup\.md/);
    assert.match(result.stderr, /upgrade migration/);
    assert.equal(started, '', 'the node must not open the old state');
  }
});

test('chain data is reopened by the stack and ledger version that wrote it', (t) => {
  for (const [stack, image] of [
    ['next', 'billing-3,manifest-1,sku-1'],
    ['production', 'billing-2,manifest-1,sku-1'],
    ['upgrade', 'billing-2,manifest-1,sku-1'],
  ]) {
    const { result, started } = chainFixture(t, {
      marker: `${stack} ${image}\n`,
      image: `${image}\n`,
      stack,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(started, /^start --home=/);
  }
});

test('an image or Compose service without the record never touches chain data', (t) => {
  for (const options of [
    { image: null },
    { image: '' },
    { stack: null },
    { stack: '' },
  ]) {
    for (const genesis of [true, false]) {
      const { result, started } = chainFixture(t, {
        marker: 'next billing-3,manifest-1,sku-1\n',
        ...options,
        genesis,
      });
      assert.equal(result.status, 1, JSON.stringify({ options, genesis }));
      assert.match(result.stderr, /devnet\.sh/);
      assert.equal(started, '');
    }
  }
});

test('a fresh chain records its state only once initialization is complete', () => {
  const write = 'echo "$CHAIN_STATE_VERSION" > "$CHAIN_STATE_MARKER"';
  const record = initChain.indexOf(write);
  assert.notEqual(record, -1);
  assert.equal(
    initChain.indexOf(write, record + 1),
    -1,
    'the record is written in one place',
  );
  assert.ok(record > initChain.indexOf('$BINARY init '));
  assert.ok(record > initChain.lastIndexOf('sed -i '));
  assert.ok(record < initChain.lastIndexOf('$BINARY start '));
  assert.ok(
    initChain.includes(
      'CHAIN_STATE_VERSION="$DEVNET_STACK $(cat "$CHAIN_STATE_VERSION_FILE")"',
    ),
  );
});
