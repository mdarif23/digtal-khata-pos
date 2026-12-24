export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export const denied = (message: string, status = 403) => json({ message }, status);
