export const GS1_GROUP_SEPARATOR = "\x1d";

type Element = [identifier: string, value: string];

const FIXED_LENGTH: Readonly<Record<string, number>> = {
  "00": 18,
  "01": 14,
  "02": 14,
  "11": 6,
  "12": 6,
  "13": 6,
  "15": 6,
  "16": 6,
  "17": 6,
  "20": 2,
};

// Common variable-length elements on supplier and retail labels.
const VARIABLE_LENGTH: Readonly<Record<string, number>> = {
  "10": 20,
  "21": 20,
  "22": 20,
  "30": 8,
  "37": 8,
  "240": 30,
  "241": 30,
};

function readElementString(code: string): Element[] {
  const elements: Element[] = [];
  for (const group of code.split(GS1_GROUP_SEPARATOR)) {
    let remaining = group;
    while (remaining) {
      const identifier = remaining.match(/^(?:3[1-6]\d[0-5]|392\d|24[01]|\d{2})/)?.[0];
      if (!identifier) throw new Error("Invalid GS1 barcode data.");
      const data = remaining.slice(identifier.length);
      const fixedLength = /^3[1-6]\d[0-5]$/.test(identifier) ? 6 : FIXED_LENGTH[identifier];
      if (fixedLength) {
        const value = data.slice(0, fixedLength);
        if (value.length !== fixedLength || !/^\d+$/.test(value)) {
          throw new Error(`Invalid GS1 data for identifier ${identifier}.`);
        }
        elements.push([identifier, value]);
        remaining = data.slice(fixedLength);
        continue;
      }
      const maxLength = /^392\d$/.test(identifier) ? 15 : VARIABLE_LENGTH[identifier];
      if (!maxLength) throw new Error(`Unsupported GS1 identifier ${identifier}. Enter the batch details manually.`);
      if (!data || data.length > maxLength) {
        throw new Error(`Invalid GS1 data for identifier ${identifier}. Check your scanner’s group separator setting.`);
      }
      // Variable-length data consumes the group. Digits inside a lot can look like another AI.
      elements.push([identifier, data]);
      break;
    }
  }
  return elements;
}

function readDigitalLink(code: string): Element[] {
  const url = new URL(code);
  const path = url.pathname.split("/");
  const gtin = path.findIndex((part, index) => part === "01" && /^\d{14}$/.test(path[index + 1] ?? ""));
  const qualifiers = gtin < 0 ? [] : path.slice(gtin + 2);
  if (gtin < 0 || qualifiers.length % 2 !== 0) throw new Error("Invalid GS1 Digital Link.");

  const elements: Element[] = [];
  for (let index = 0; index < qualifiers.length; index += 2) {
    if (qualifiers[index] === "10") {
      elements.push(["10", decodeURIComponent(qualifiers[index + 1]!)]);
    }
  }
  return [...elements, ...url.searchParams.getAll("17").map((date): Element => ["17", date])];
}

function readExpiry(value: string, currentYear: number): string {
  if (!/^\d{6}$/.test(value)) throw new Error("Invalid GS1 expiry date. Expected YYMMDD.");
  const shortYear = Number(value.slice(0, 2));
  const firstYear = currentYear - 49;
  const year = firstYear + (shortYear - (firstYear % 100) + 100) % 100;
  const month = Number(value.slice(2, 4));
  const day = Number(value.slice(4, 6));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day > lastDay) throw new Error("Invalid GS1 expiry date.");
  return new Date(Date.UTC(year, month - 1, day || lastDay)).toISOString().slice(0, 10);
}

/** Extract a lot and expiry from GS1 scan data, printed AI text, or a Digital Link. */
export function parseGs1BatchLabel(raw: string, currentYear = new Date().getFullYear()) {
  const code = raw.trim().replace(/^\](?:C1|d2|Q3|e0|e1|d1|Q1)/, "");
  if (!code || code.length > 1024) throw new Error("Scan or paste a GS1 supplier label.");

  let elements: Element[];
  if (/^https?:\/\//i.test(code)) {
    try {
      elements = readDigitalLink(code);
    } catch {
      throw new Error("Invalid GS1 Digital Link.");
    }
  } else if (code.startsWith("(")) {
    elements = Array.from(code.matchAll(/\((\d{2,4})\)(.*?)(?=\(\d{2,4}\)|$)/gs),
      ([, identifier, value]): Element => [identifier!, value!.trim()],
    );
  } else {
    elements = readElementString(code.replaceAll("^", GS1_GROUP_SEPARATOR));
  }

  const lots = elements.filter(([identifier]) => identifier === "10");
  const expiries = elements.filter(([identifier]) => identifier === "17");
  if (lots.length !== 1 || expiries.length !== 1) {
    throw new Error("The GS1 label must contain one batch number (10) and one expiry date (17).");
  }
  const batchNumber = lots[0]![1];
  if (!/^[0-9A-Za-z!"%&'()*+,./:;<=>?_\-]{1,20}$/.test(batchNumber)) {
    throw new Error("Invalid GS1 batch number.");
  }
  return { batchNumber, expiryDate: readExpiry(expiries[0]![1], currentYear) };
}
