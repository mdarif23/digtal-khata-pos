import type { Journal } from "../../journal";
import { cacheProducts, isLookup, journals } from "../history";
import { preparePosting } from "./postings";
import { denied, json } from "../../response";
import { claimDrawer, settleSale } from "./tenders";

export { freezePayment } from "./tenders";

const writes = /^\/(auth\/device\/baskets|auth\/device\/office|auth\/device\/stock|auth\/device\/trade|auth\/device\/operations|auth\/device\/register\/assist|sales|registers\/\d+\/open|sessions\/\d+\/close|hardware\/commands)$/;

type RegisterAccess = {
  readonly scope: string;
  readonly terminal?: number;
  readonly advanced: boolean;
  readonly baskets: boolean;
  readonly autoDrawer: boolean;
};

export function checkoutRoute(db: Journal, register: RegisterAccess, path: string, post: boolean) {
  const scope = register.scope;
  if (post && path === "/hardware/commands" && !register.autoDrawer)
    return denied("Automatic drawer opening is disabled.", 403);
  const history = journals(db, scope);
  const basket = post && path === "/auth/device/baskets";
  if (basket && (!register.baskets || history.operations.read().pending || db.summary().pending))
    return denied("Check basket access and resolve pending payments first.", 409);

  // A debounced quote or batch lookup must not acquire or release the shift lock.
  const writing = post && writes.test(path);
  if (!writing && !isLookup(path, post, register.advanced))
    return denied("This task is unavailable on the Windows pilot.", 404);
  const changingShift = post && /^\/(sessions|registers)\//.test(path);
  if (changingShift && db.summary().pending)
    return denied("Check the pending receipt before changing shifts.", 409);
  if (post && path !== "/auth/device/operations" && history.operations.read().pending &&
    (changingShift || path === "/auth/device/register/assist"))
    return denied("Check the pending register operation.", 409);

  async function dispatch(
    req: Request,
    search: string,
    send: (path: string, body: unknown, shift?: number) => Promise<Response>,
  ): Promise<Response> {
    const body = post ? await req.json() : undefined;
    if (scope !== register.scope) throw Error("Register changed.");
    const settle = preparePosting(db, history, scope, path, writing, body);
    if (settle instanceof Response) return settle;
    if (post && path === "/hardware/commands") claimDrawer(db, scope, register.terminal!, body);

    const frozen = post && path === "/sales" ? db.sending(scope, body) : null;
    const reply = await send(path + search, frozen?.payload ?? body, frozen ? db.read(scope, "shift") : undefined);
    const value = await reply.json();
    if (scope !== register.scope) throw Error("Register changed.");
    settle(reply, value);
    if (frozen) {
      const error = settleSale(db, scope, frozen, reply.status, value?.data);
      if (error) return error;
    }
    if (reply.ok && path === "/products") {
      try { cacheProducts(db, scope, search, value); }
      catch { return denied("Check local storage before accepting cash.", 507); }
    }
    return json(value, reply.status);
  }

  return { writing, dispatch };
}
