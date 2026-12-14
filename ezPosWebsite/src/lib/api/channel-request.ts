import { API_BASE, getAccessToken, sendPortalRequest } from "./auth";

// A lost response must never replay a live mutation or return an old secret.
export async function channelRequest(
  path: string,
  businessId: number,
  init: RequestInit,
  headers: Headers,
  token: string | null,
) {
  const id = crypto.randomUUID();
  const url = API_BASE + path + "?operationId=" + id;
  try {
    const response = await fetch(url, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(20000),
    });
    if (
      response.status < 500 &&
      (!response.ok ||
        (await response
          .clone()
          .json()
          .then((body) => body?.success === true)
          .catch(() => false)))
    )
      return response;
  } catch {
    /* Query the receipt, never retry the write. */
  }
  let status: number | undefined;
  for (const delay of [0, 600, 1300]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const current = getAccessToken();
    if (current !== token) break;
    try {
      const result = await sendPortalRequest(
        () =>
          fetch(API_BASE + "/api/businesses/" + businessId + "/channel-operations/" + id, {
            method: "GET",
            headers,
            cache: "no-store",
            signal: AbortSignal.timeout(3500),
          }),
        "GET",
        headers,
        current,
      );
      if (result.ok) {
        const receipt = await result.json();
        status = receipt?.data?.status;
        if (status) break;
      } else if (result.status === 401 || result.status === 403) break;
    } catch {
      /* The operation may still be running. */
    }
  }
  const message =
    status && status >= 200 && status < 300
      ? "Request completed. Review the refreshed records. If a secret was lost, revoke it and create a replacement."
      : status && status >= 400 && status < 500
        ? "Request declined. Review the current settings before trying again."
        : "Result still unknown. Check activity or contact support before repeating this action.";
  return Response.json({ success: false, message: message + " Reference " + id }, { status: 409 });
}
