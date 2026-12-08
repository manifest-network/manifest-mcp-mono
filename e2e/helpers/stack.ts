// The devnet runs one of two stacks, selected by E2E_STACK for devnet.sh and
// for these tests alike. CI runs both.
//
//   production  the releases the Manifest networks run: Fred v0.14.3 and
//               manifest-ledger v2.4.0, which settles billing per lease.
//   next        the submodule pins: Fred main and manifest-ledger v2.5.0,
//               which settles billing per stream.
//
// A test that depends on the chain's settlement model reads `settlement`; it
// never infers the model from a failed request.
const stack = process.env.E2E_STACK ?? 'next';
if (stack !== 'production' && stack !== 'next') {
  throw new Error('E2E_STACK must be production or next');
}

export const devnetStack: 'production' | 'next' = stack;

export const settlement: 'lease' | 'stream' =
  stack === 'production' ? 'lease' : 'stream';

export const composeArgs =
  stack === 'production'
    ? [
        'compose',
        '-f',
        'e2e/docker-compose.yml',
        '-f',
        'e2e/docker-compose.production.yml',
      ]
    : ['compose', '-f', 'e2e/docker-compose.yml'];
