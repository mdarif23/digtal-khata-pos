// Treat the launch URL only as a request. Resolve it against /auth/me before
// binding offline storage, fetching locations or issuing business requests.
export function selectBusiness<T extends { businessId: number }>(
  memberships: T[], requested: string | null,
): T | undefined {
  if (requested === null) return memberships.length === 1 ? memberships[0] : undefined;
  if (!/^[1-9]\d*$/.test(requested)) return undefined;
  return memberships.find(m => String(m.businessId) === requested);
}
