// Match devnet.sh. Production and upgrade use the same per-lease ledger,
// with Fred v0.14.3 and the Fred submodule respectively. Only next uses
// the per-stream ledger submodule. Never infer settlement from a failed read.
const stack = process.env.E2E_STACK ?? 'next';
if (stack !== 'production' && stack !== 'upgrade' && stack !== 'next') {
  throw new Error('E2E_STACK must be production, upgrade or next');
}

export const devnetStack: 'production' | 'upgrade' | 'next' = stack;

export const settlement: 'lease' | 'stream' =
  stack === 'next' ? 'stream' : 'lease';

export const composeArgs = ['compose', '-f', 'e2e/docker-compose.yml'];
if (stack !== 'next') {
  composeArgs.push('-f', `e2e/docker-compose.${stack}.yml`);
}
