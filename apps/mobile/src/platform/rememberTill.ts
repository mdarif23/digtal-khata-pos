type Branch = { businessId: number; locationId: number; checkout?: boolean };

// A local shortcut only. The server still requires the installation proof and cashier rights.
export function rememberedTill(raw: string | null, origin: string, branch: Branch) {
  if (!branch.checkout || !raw || !origin) return null;
  try {
    const item = JSON.parse(raw);
    if (item.origin !== origin || item.businessId !== branch.businessId || item.locationId !== branch.locationId ||
        !Number.isSafeInteger(item.terminalId) || item.terminalId <= 0 || item.terminalId > 2147483647) return null;
    return item.terminalId as number;
  } catch {
    return null;
  }
}
