/** Host-only ports. Keep this object outside the renderer and business queue.
 * The vault must provision a stable UUID and a random 32-byte base64url key
 * once, using platform-protected non-roaming storage. No plaintext fallback.
 */
type Installation = {
  installationId: string;
  installationKey: string;
  platform: "windows" | "android" | "ios";
};
type Branch = { businessId: number; locationId: number; terminalId: number | null };
type Binding = Branch & Installation;
export type DeviceScope = Branch & Omit<Installation, "installationKey"> & {
  userId: number;
  destination: string;
};
export type DeviceSnapshot = DeviceScope & {
  issuedAt: number;
  expiresAt: number;
  accessMode: "full" | "read_only";
  subscription: string;
  permissions: readonly string[];
  canSell: false;
};
type Credentials = {
  sessionId: number;
  accessToken: string;
  refreshToken: string;
  snapshot: DeviceSnapshot;
};
type StoredSession = Credentials & { origin: string; checked: number; highWater: number };
export interface DeviceVault {
  installation(): Promise<Installation>;
  read(): Promise<StoredSession | null>;
  replace(value: StoredSession | null): Promise<void>;
}

type Login = { email: string; password: string; code?: string };
type Rotation = Binding & { refreshToken: string };
/** Pin to one trusted server, disable redirects, unwrap data and map 401/403
 * to DeviceAccessDenied. Never include the request or credentials in errors. */
export interface DeviceTransport {
  readonly origin: string;
  login(input: Binding & Login): Promise<Credentials>;
  refresh(input: Rotation): Promise<Credentials>;
  logout(input: Rotation): Promise<void>;
}
export class DeviceAccessDenied extends Error {}

function matches(s: DeviceSnapshot, scope: DeviceScope) {
  return s.installationId === scope.installationId && s.platform === scope.platform &&
    s.businessId === scope.businessId && s.locationId === scope.locationId &&
    s.terminalId === scope.terminalId && s.userId === scope.userId && s.destination === scope.destination;
}

function branch(s: Branch): Branch {
  return { businessId: s.businessId, locationId: s.locationId, terminalId: s.terminalId };
}

/** One serialized host per installation. Only return public snapshots to UI.
 * The clock must advance across sleep and restart. Loss of trusted time
 * requires a connection. Expiry never deletes business records.
 */
export class InstalledSession {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private vault: DeviceVault, private transport: DeviceTransport, private now: () => number) {}

  private run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async save(reply: Credentials, expected: DeviceScope, checked: number) {
    const s = reply.snapshot;
    if (!matches(s, expected) || s.canSell !== false || !Number.isSafeInteger(s.userId) || s.userId <= 0 ||
        !s.destination || !Number.isFinite(checked) || !Number.isFinite(s.issuedAt) || !Number.isFinite(s.expiresAt) ||
        s.expiresAt - s.issuedAt > 4 * 3600000) {
      await this.vault.replace(null);
      throw new DeviceAccessDenied("Verify this installation online.");
    }
    await this.vault.replace({ ...reply, origin: this.transport.origin, checked, highWater: checked });
    return s;
  }

  signIn(target: Branch, login: Login) {
    return this.run(async () => {
      if (await this.vault.read()) throw new DeviceAccessDenied("Sign out first.");
      const device = await this.vault.installation();
      const checked = this.now();
      const reply = await this.transport.login({ ...login, ...device, ...branch(target) });
      const { installationId, platform } = device;
      return this.save(reply, { ...reply.snapshot, ...branch(target), installationId, platform }, checked);
    });
  }

  private async current() {
    const session = await this.vault.read();
    const device = await this.vault.installation();
    if (!session || session.origin !== this.transport.origin ||
        session.snapshot.installationId !== device.installationId || session.snapshot.platform !== device.platform) {
      throw new DeviceAccessDenied("Verify the original installation and server.");
    }
    return { session, device };
  }

  refresh() {
    return this.run(async () => {
      const { session, device } = await this.current();
      const checked = this.now();
      try {
        const reply = await this.transport.refresh({
          ...branch(session.snapshot), ...device, refreshToken: session.refreshToken,
        });
        return await this.save(reply, session.snapshot, checked);
      } catch (error) {
        if (error instanceof DeviceAccessDenied) await this.vault.replace(null);
        throw error;
      }
    });
  }

  logout() {
    return this.run(async () => {
      const { session, device } = await this.current();
      await this.vault.replace(null);
      await this.transport.logout({ ...branch(session.snapshot), ...device, refreshToken: session.refreshToken });
    });
  }

  offline(scope: DeviceScope) {
    return this.run(async () => {
      const { session } = await this.current();
      const { snapshot, highWater, checked } = session;
      const now = this.now();
      if (!matches(snapshot, scope)) throw new DeviceAccessDenied("Wrong operator, branch or device.");
      if (!Number.isFinite(now) || !(now >= highWater && highWater >= checked) ||
          !(now - checked < snapshot.expiresAt - snapshot.issuedAt) || snapshot.accessMode !== "full") {
        // Latch denial across restarts, even if the clock subsequently catches up.
        await this.vault.replace({ ...session, highWater: Number.MAX_SAFE_INTEGER });
        throw new DeviceAccessDenied("Reconnect to verify time and access.");
      }
      await this.vault.replace({ ...session, highWater: now });
      return snapshot;
    });
  }
}
