import { readFile, mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { object, REFRESH_HOLD_MS, RefreshDeferred, requiredString, rotationUncertain } from './api.js';
import type { AccountOptions, DeviceCredentials } from './api.js';
import { MuseError } from './errors.js';

const journalName = '.muse-client-rotation.json';

export function defaultCredentialsDirectory(): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'MuseGadgetPair')
    : '/var/lib/musegadget';
}

async function withPairLock<T>(directory: string, action: () => Promise<T>, waitMs = 0): Promise<T> {
  const lockPath = join(directory, 'pair.lock');
  const deadline = performance.now() + waitMs;
  let lock;
  while (!lock) {
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (performance.now() >= deadline) throw new MuseError('Muse pairing directory is locked; retry later.');
      await delay(25);
    }
  }
  try {
    await lock.writeFile(String(process.pid));
    return await action();
  } finally { await lock.close(); await unlink(lockPath); }
}

/** Remove local pairing credentials, keeping the device identity and SDK token.
 * Returns false if no pairing exists. Does not revoke the device on Muse.
 */
export async function unpair(directory = defaultCredentialsDirectory()): Promise<boolean> {
  try {
    return await withPairLock(directory, async () => {
      let removed = true;
      try { await unlink(join(directory, 'pairing.json')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        removed = false;
      }
      await unlink(join(directory, journalName)).catch(() => {});
      return removed;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Reads the pairing files from the original gadget SDK / macOS experiment. */
export async function loadCredentials(directory = defaultCredentialsDirectory()): Promise<DeviceCredentials> {
  const [pairing, identity] = await Promise.all([
    readFile(join(directory, 'pairing.json'), 'utf8').then((s) => object(JSON.parse(s))),
    readFile(join(directory, 'identity.json'), 'utf8').then((s) => object(JSON.parse(s))),
  ]);
  const mac = requiredString(identity.mac, 'paired identity MAC');
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac)) throw new Error('Invalid paired identity MAC');
  let sdkToken: string | undefined;
  try { sdkToken = (await readFile(join(directory, 'sdk_token'), 'utf8')).trim() || undefined; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return {
    accessToken: requiredString(pairing.access_token, 'device access token'),
    refreshToken: requiredString(pairing.refresh_token, 'device refresh token'),
    deviceId: `homelink-${mac.replaceAll(':', '').slice(-6)}`, sdkToken,
    sdkTokenHint: typeof pairing.sdk_token_hint === 'string' && pairing.sdk_token_hint.length === 12
      ? pairing.sdk_token_hint : undefined,
    apiUrl: typeof pairing.api_url_v2 === 'string' ? pairing.api_url_v2 || undefined : undefined,
    noiseHost: typeof pairing.noise_host === 'string' ? pairing.noise_host || undefined : undefined,
    preferredVmId: typeof pairing.preferred_vm_id === 'string' ? pairing.preferred_vm_id || undefined : undefined,
    savedAt: typeof pairing.access_token_saved_at === 'number' ? pairing.access_token_saved_at : undefined,
  };
}

/** Atomically updates the original pairing file; never logs tokens. */
export async function saveCredentials(credentials: DeviceCredentials, directory = defaultCredentialsDirectory()): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'pairing.json');
  let previous: Record<string, unknown> = {};
  try { previous = object(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const data = { ...previous, access_token: credentials.accessToken, refresh_token: credentials.refreshToken,
    ...(credentials.sdkTokenHint !== undefined ? { sdk_token_hint: credentials.sdkTokenHint } : {}),
    ...(credentials.preferredVmId ? { preferred_vm_id: credentials.preferredVmId } : {}),
    token_type: 'device', api_url_v2: credentials.apiUrl ?? '', noise_host: credentials.noiseHost ?? '',
    access_token_saved_at: credentials.savedAt ?? Math.floor(Date.now() / 1000) };
  await writePrivate(directory, 'pairing.json', data);
}

async function writePrivate(directory: string, name: string, data: object): Promise<void> {
  const path = join(directory, name);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(data, null, 2)); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
    if (process.platform !== 'win32') {
      const dir = await open(directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } finally { await unlink(temporary).catch(() => {}); }
}

async function readJournal(directory: string) {
  try { return object(JSON.parse(await readFile(join(directory, journalName), 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** File-backed refresh transaction. Never hold the pairing lock across a network request. */
export async function loadAccountOptions(directory = defaultCredentialsDirectory()): Promise<AccountOptions> {
  return {
    credentials: await loadCredentials(directory),
    async withRefresh(previous, issue) {
      const fingerprint = createHash('sha256').update(previous.refreshToken.split(':').at(-1)!).digest('hex');
      const attempt = randomUUID();
      const verifyOwner = async () => {
        const current = await loadCredentials(directory);
        if (current.refreshToken !== previous.refreshToken || current.accessToken !== previous.accessToken
            || current.deviceId !== previous.deviceId) throw new MuseError('Muse pairing changed; reload credentials');
      };
      // A refresh may consume the token even if we never see the response. Record intent first,
      // so reconnects, other processes and a restart cannot immediately reuse that token.
      const interrupted = await withPairLock(directory, async () => {
        await verifyOwner();
        const journal = await readJournal(directory);
        const sameToken = journal?.fingerprint === fingerprint;
        const now = Date.now();
        if (sameToken && typeof journal.started === 'number' && now - journal.started < REFRESH_HOLD_MS) {
          throw new RefreshDeferred();
        }
        await writePrivate(directory, journalName, { fingerprint, attempt, started: now });
        return sameToken;
      }, 2000);
      const clear = () => unlink(join(directory, journalName)).catch(() => {});
      let next: DeviceCredentials;
      try { next = await issue(); }
      catch (error) {
        if (!interrupted && !rotationUncertain(error)) {
          await withPairLock(directory, async () => {
            if ((await readJournal(directory))?.attempt === attempt) await clear();
          }, 2000).catch(() => {});
        }
        throw error;
      }
      // Another process may briefly hold the lock while checking our pending refresh.
      await withPairLock(directory, async () => {
        await verifyOwner();
        if ((await readJournal(directory))?.attempt !== attempt) throw new MuseError('Muse token refresh superseded');
        await saveCredentials(next, directory);
        await clear();
      }, 2000);
      return next;
    },
  };
}
