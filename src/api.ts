import { MuseError, MuseHttpError, MuseProtocolError } from './errors.js';

export interface DeviceCredentials {
  accessToken: string;
  refreshToken: string;
  /** The node_id used during pairing, e.g. homelink-123abc. */
  deviceId: string;
  sdkToken?: string;
  /** First 12 characters of the SDK token used when this device paired. */
  sdkTokenHint?: string;
  apiUrl?: string;
  noiseHost?: string;
  /** Optional VM chosen in the Muse app during provisioning. */
  preferredVmId?: string;
  savedAt?: number;
}
export interface MuseVM {
  id: string;
  name: string;
  url: string;
  authToken: string;
  isDefault: boolean;
  state?: string;
}
export interface AccountOptions {
  credentials: DeviceCredentials;
  /** Must durably save rotated tokens before resolving. */
  onCredentials?: (credentials: DeviceCredentials) => Promise<void> | void;
  /** Wrap one refresh in a storage transaction. See loadAccountOptions(). */
  withRefresh?: (previous: DeviceCredentials, issue: () => Promise<DeviceCredentials>) => Promise<DeviceCredentials>;
  /** Explicitly trust a non-production HTTPS API or Noise host. */
  allowCustomServers?: boolean;
  /** Non-fatal configuration warnings; never contains a full token. */
  onWarning?: (message: string) => void;
  fetch?: typeof globalThis.fetch;
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MuseProtocolError('Expected JSON object');
  return value as Record<string, unknown>;
}
export function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) throw new MuseProtocolError(`Missing ${label}`);
  return value;
}

const API_ORIGIN = 'https://api.muse.ai';
export const USER_AGENT = 'muse-client/0.5.0';
export const NOISE_HOST = 'hatch.metaaivm.com';
export const REFRESH_HOLD_MS = 300_000;
export class RefreshDeferred extends MuseError {
  constructor() { super('Muse token refresh pending or interrupted; retry later'); }
}

/** A dropped response may have consumed the refresh token. Do not immediately present it again. */
export function rotationUncertain(error: unknown): boolean {
  return !(error instanceof MuseHttpError) || (error.status >= 500 && error.status !== 503);
}

export class MuseAccount {
  private current: DeviceCredentials;
  private refreshing?: Promise<DeviceCredentials>;
  private retryRefreshAt = 0;
  constructor(private readonly options: AccountOptions) {
    this.current = { ...options.credentials };
    requiredString(this.current.accessToken, 'access token');
    requiredString(this.current.deviceId, 'device ID');
    if (this.current.sdkTokenHint && this.current.sdkToken
        && this.current.sdkTokenHint !== this.current.sdkToken.trim().slice(0, 12)) {
      options.onWarning?.('The SDK token has changed since pairing. Refreshing device credentials does not change the SDK token associated with this device. Run cli unpair, then cli pair with the new token.');
    }
  }
  get credentials(): DeviceCredentials { return { ...this.current }; }
  private get root(): URL {
    const root = new URL(this.current.apiUrl || API_ORIGIN);
    if (root.protocol !== 'https:' || root.username || root.password) throw new MuseError('Muse API requires HTTPS');
    const host = this.current.noiseHost || NOISE_HOST;
    if (/[\s/@?#\\]/.test(host)) throw new MuseError('Invalid Noise host');
    if (!this.options.allowCustomServers && (![API_ORIGIN, 'https://hatch-api.meta.ai'].includes(root.origin)
        || host !== NOISE_HOST)) throw new MuseError('Unknown Muse API or Noise host');
    return root;
  }
  private request(path: string, token: string, body?: unknown, signal = AbortSignal.timeout(15000)): Promise<Response> {
    return (this.options.fetch ?? globalThis.fetch)(new URL(path, this.root), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-API-Version': '1.0.0',
        'User-Agent': USER_AGENT, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      redirect: 'error',
    });
  }
  private async call(path: string, token: string, body?: unknown): Promise<unknown> {
    const response = await this.request(path, token, body);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new MuseHttpError(response.status, path);
    }
    return response.json();
  }
  /** One device-authenticated wake attempt. A refusal must not trigger credential rotation. */
  async wakeVM(vmId: string, signal?: AbortSignal): Promise<Pick<Response, 'status' | 'headers' | 'ok'>> {
    const timeout = AbortSignal.timeout(10_000);
    const response = await this.request('/vm/wake', this.current.accessToken, {
      vm_id: requiredString(vmId, 'VM ID'),
    }, signal ? AbortSignal.any([signal, timeout]) : timeout);
    void response.body?.cancel().catch(() => {});
    return { status: response.status, headers: response.headers, ok: response.ok };
  }
  refresh(): Promise<DeviceCredentials> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.rotate().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  private async rotate(): Promise<DeviceCredentials> {
    // Reject invalid local configuration before recording any attempted token use.
    void this.root;
    if (Date.now() < this.retryRefreshAt) throw new RefreshDeferred();
    const issue = async () => {
      try { return await this.issueTokens(); }
      catch (error) {
        if (rotationUncertain(error)) this.retryRefreshAt = Date.now() + REFRESH_HOLD_MS;
        throw error;
      }
    };
    const next = this.options.withRefresh ? await this.options.withRefresh(this.credentials, issue) : await issue();
    // Commit only after the storage transaction validates ownership. Keep the
    // rotated tokens if a caller's onCredentials callback subsequently fails.
    this.current = { ...next };
    await this.options.onCredentials?.({ ...next });
    return { ...next };
  }
  private async issueTokens(): Promise<DeviceCredentials> {
    const raw = requiredString(this.current.refreshToken, 'refresh token').split(':').at(-1)!;
    const result = object(await this.call('/device_token/refresh', `hatch_refresh:${raw}`, {
      device_id: this.current.deviceId,
      ...(this.current.sdkToken ? { sdk_token: this.current.sdkToken } : {}),
    }));
    const data = object(result.payload ?? result);
    return { ...this.current,
      accessToken: requiredString(data.access_token, 'refreshed access token'),
      refreshToken: requiredString(data.refresh_token, 'refreshed refresh token'),
      savedAt: Math.floor(Date.now() / 1000),
    };
  }
  async listVMs(): Promise<MuseVM[]> {
    if (this.current.savedAt && Date.now() / 1000 - this.current.savedAt >= 10800 && this.current.refreshToken) {
      try { await this.refresh(); }
      catch (error) {
        // A proactive refresh can wait while the previous access token still works.
        if (!(error instanceof RefreshDeferred)) throw error;
      }
    }
    let result: unknown;
    try { result = await this.call('/fetch_vms', this.current.accessToken); }
    catch (error) {
      if (!(error instanceof MuseHttpError) || error.status !== 401 || !this.current.refreshToken) throw error;
      await this.refresh();
      result = await this.call('/fetch_vms', this.current.accessToken);
    }
    const data = object(result);
    if (!Array.isArray(data.vm_list)) throw new MuseProtocolError('Muse response is missing vm_list');
    return data.vm_list.map((entry: unknown) => {
      const vm = object(entry);
      return {
        id: requiredString(vm.vm_id, 'VM ID'), name: typeof vm.vm_name === 'string' ? vm.vm_name : '',
        url: requiredString(vm.vm_ws_url ?? vm.vm_url, 'VM URL'),
        authToken: requiredString(vm.vm_auth_token, 'VM token'), isDefault: vm.default === true,
        ...(typeof vm.vm_state === 'string' ? { state: vm.vm_state } : {}),
      };
    });
  }
}
