export function target(value: string, development: boolean) {
  const origin = value.trim().replace(/\/$/, "");
  if (
    !/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(origin) &&
    !(
      development &&
      /^http:\/\/(?:127\.0\.0\.1|10\.0\.2\.2):\d{1,5}$/.test(origin)
    )
  ) {
    throw Error("Set a trusted HTTPS API origin for this build.");
  }
  return origin;
}

export function encodeKey(bytes: Uint8Array) {
  if (bytes.length !== 32) throw Error("Invalid installation key length.");
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let carry = 0,
    bits = 0,
    result = "";
  for (const byte of bytes) {
    carry = (carry << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      result += alphabet[(carry >>> bits) & 63];
    }
  }
  return result + alphabet[(carry << (6 - bits)) & 63];
}
