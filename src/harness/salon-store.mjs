// Single writer, dedicated local Postgres. While active, Postgres itself is the
// crash-durable current state: never roll an interrupted tick back to a dump.
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function openSalonStore({ dir, capture, restore, initialize, identity, registerClose, prepareOriginal }) {
  const original = join(dir, 'original.dump'), current = join(dir, 'current.dump');
  const path = join(dir, 'state.json');
  let phase;
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (state.identity !== identity || !['initializing', 'idle', 'active', 'parking', 'parked'].includes(state.phase))
      throw Error('Incompatible salon state');
    phase = state.phase;
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  async function mark(next) {
    await writeFile(`${path}.tmp`, JSON.stringify({ identity, phase: next }), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    phase = next;
  }
  const fresh = !phase;
  if (fresh) {
    // Provision a fresh private DB's schema idempotently. Capture publishes by
    // rename; a kill before the first marker can retry without seeding twice.
    await prepareOriginal?.();
    await capture(original);
    await mark('initializing');
  } else await access(original);
  registerClose(async () => {
    if (phase === 'active') {
      await capture(current);
      await mark('parking'); // only now is it safe to replace the live DB
    }
    await restore(original);
    await mark(['initializing', 'idle'].includes(phase) ? 'idle' : 'parked');
  });
  if (['initializing', 'idle'].includes(phase)) {
    await mark('initializing');
    if (!fresh) await restore(original); // discard partial setup from an interrupted seed
    await initialize();
  } else if (phase !== 'active') {
    // Mark before restoring: a kill here must retry this restore, not trust
    // whatever the DB happens to contain. No tick runs until 'active'.
    await mark('parking');
    await restore(current);
  }
  await mark('active');
}
