import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import type { DeviceVault } from "@ezpos/pos-core";
import { encodeKey } from "../target";

type Stored = NonNullable<Awaited<ReturnType<DeviceVault["read"]>>>;
type Installation = Awaited<ReturnType<DeviceVault["installation"]>>;

const sessionKey = "ezpos.reader.session.v1";
const installationKey = "ezpos.reader.device.v1";

// Never persist the bearer or cache it across a session refresh.
let token = "";
export const accessToken = () => token;

export const vault: DeviceVault = {
  async installation() {
    const old = await SecureStore.getItemAsync(installationKey);
    if (old) return JSON.parse(old) as Installation;
    const value = {
      platform: "android" as const,
      installationId: Crypto.randomUUID(),
      installationKey: encodeKey(await Crypto.getRandomBytesAsync(32)),
    };
    await SecureStore.setItemAsync(installationKey, JSON.stringify(value));
    return value;
  },
  async read() {
    const old = await SecureStore.getItemAsync(sessionKey);
    return old ? { ...(JSON.parse(old) as Stored), accessToken: token } : null;
  },
  async replace(value) {
    token = "";
    if (!value) return SecureStore.deleteItemAsync(sessionKey);
    await SecureStore.setItemAsync(
      sessionKey,
      JSON.stringify({ ...value, accessToken: "" }),
    );
    token = value.accessToken;
  },
};
