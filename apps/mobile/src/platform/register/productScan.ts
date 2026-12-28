type Read = { type: string; data: string };
type Result = "wait" | "invalid" | "changed" | "ignored" | "accepted";

function validDigits(value: string, length: number) {
  if (value.length !== length || !/^[0-9]+$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < length; i++)
    sum += Number(value[length - 1 - i]) * (i % 2 ? 3 : 1);
  return sum % 10 === 0;
}

function validProduct({ type, data }: Read) {
  if (typeof data !== "string") return false;
  switch (type) {
    case "ean13": return validDigits(data, 13);
    case "ean8": return validDigits(data, 8);
    case "upc_a": return validDigits(data, 12);
    case "upc_e": {
      if (!/^[01][0-9]{7}$/.test(data)) return false;
      // Expand the compressed UPC for validation only. Look up the original digits.
      const [n,a,b,c,d,e,f,check] = data;
      const body = f <= "2" ? a+b+f+"0000"+c+d+e
        : f === "3" ? a+b+c+"00000"+d+e
        : f === "4" ? a+b+c+d+"00000"+e
        : a+b+c+d+e+"0000"+f;
      return validDigits(n+body+check, 12);
    }
    case "itf14": return validDigits(data, 14);
    case "code39":
    case "code128":
      return data.length <= 120 && !!data.trim() &&
        !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(data);
    default: return false;
  }
}

// One camera opening owns one decision. A valid check digit alone cannot
// distinguish a product from a different, equally valid camera misread.
export function productScan() {
  let candidate: (Read & { at: number }) | undefined;
  let finished = false;
  return {
    reset() { candidate = undefined; },
    cancel() { finished = true; },
    read(frame: Read, now: number): Result {
      if (finished) return "ignored";
      if (!Number.isFinite(now) || !validProduct(frame)) {
        candidate = undefined;
        return "invalid";
      }
      const prior = candidate;
      if (!prior || now < prior.at || now - prior.at > 2000 ||
          prior.type !== frame.type || prior.data !== frame.data) {
        candidate = { type: frame.type, data: frame.data, at: now };
        return prior && (prior.type !== frame.type || prior.data !== frame.data)
          ? "changed" : "wait";
      }
      // Ignore bursts of duplicate native events without moving the timer.
      if (now - prior.at < 160) return "wait";
      finished = true;
      return "accepted";
    },
  };
}
