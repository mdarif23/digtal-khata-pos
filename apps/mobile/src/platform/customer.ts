// The customer app uses the same two origin settings as the web release.
// Neither the login form nor an installation profile can redirect credentials.
export const customerId = "com.ezpos.mobile";
const rehearsalApi = "https://api.ezpos.invalid";
const rehearsalSite = "https://ezpos.invalid";

function publicOrigin(value: unknown, setting: string) {
  const origin = typeof value === "string" ? value.toLowerCase().replace(/\/$/, "") : "";
  const match = /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(origin);
  const labels = match?.[1].split(".") ?? [];
  if (
    !match || Number(match[2]) > 65535 || match[1].length > 253 ||
    labels.length < 2 || !/^[a-z]{2,63}$/.test(labels[labels.length - 1]) ||
    labels.some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    /(?:^|\.)(?:invalid|localhost|local|lan|internal|home|arpa|test|example|onion|example\.(?:com|net|org))$/.test(match[1])
  ) throw new Error(`Set ${setting} to an approved public HTTPS origin without a path.`);
  return origin;
}

export function customerSettings(api: unknown, site: unknown, rehearsal: boolean) {
  if (rehearsal) return { api: rehearsalApi, site: rehearsalSite, rehearsal: true };
  return { api: publicOrigin(api, "API_ORIGIN"), site: publicOrigin(site, "APP_URL"), rehearsal: false };
}

export function customerConfig(expo: {
  android: { package: string };
  extra?: { customer?: { api: string; site: string; rehearsal: boolean } };
}) {
  if (expo.android.package !== customerId) return null;
  const settings = expo.extra?.customer;
  return customerSettings(settings?.api, settings?.site, settings?.rehearsal === true);
}
