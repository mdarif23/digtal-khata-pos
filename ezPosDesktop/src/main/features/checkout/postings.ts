import type { Journal } from "../../journal";
import type { journals } from "../history";
import { denied, json } from "../../response";
import { definiteRejection } from "./tenders";

// The caller holds the write lock through settlement. Start the matching
// journal before the network request and retain it on ambiguous responses.
export function preparePosting(
  db: Journal,
  { operations: history, office: desk, stock: inventory, trade: trades }: ReturnType<typeof journals>,
  scope: string,
  path: string,
  writing: boolean,
  body: any,
) {
  const office = writing && path === "/auth/device/office";
  const stock = writing && path === "/auth/device/stock";
  const trade = writing && path === "/auth/device/trade";
  const operations = writing && path === "/auth/device/operations";
  // A receipt saved on this device can still need acknowledgement while
  // the server sees only an unused grant or no reservation at all.
  if (writing && ((operations && body.action === "close") || /^\/sessions\/\d+\/close$/.test(path))) {
    const state = db.recovery(scope);
    if (state.offline || state.reserved) return denied("Sync offline cash and return unused baskets before closing.", 409);
  }
  const officeCheck = office && body.action === "recover";
  const officeWrite = office && !["local", "menu", "list", "recover"].includes(body.action);
  if (office && body.action === "local") return json({ data: desk.read() });
  if (officeCheck && (!desk.read().pending || desk.read().pending?.key !== body.key)) return denied("Check the original expense or order.", 409);
  if (writing && !officeCheck && desk.read().pending) return denied("Check the previous expense or order.", 409);
  const stockCheck = stock && body.action === "recover";
  const stockWrite = stock && !["local", "menu", "list", "recover"].includes(body.action);
  if (stock && body.action === "local") return json({ data: inventory.read() });
  if (stockCheck && (!inventory.read().pending || inventory.read().pending?.key !== body.key)) return denied("Check the original stock action.", 409);
  if (writing && !stockCheck && inventory.read().pending) return denied("Check the previous stock action.", 409);
  if (officeWrite) {
    if (db.summary().pending || history.read().pending || trades.read().pending) return denied("Check the previous transaction.", 409);
    desk.start(body);
  }
  if (stockWrite) {
    if (db.summary().pending || history.read().pending || trades.read().pending) return denied("Check the previous transaction.", 409);
    inventory.start(body);
  }
  const check = trade && body.action === "recover";
  // Previews never reserve a recovery key or bypass an unresolved transaction.
  const preview = trade && ["previewExchange", "previewPricing"].includes(body.action);
  const submit = trade && !preview && !["local", "lookup", "status", "recover"].includes(body.action);
  if (trade && body.action === "local") return json({ data: trades.read() });
  if (check && (!trades.read().pending || trades.read().pending?.key !== body.key)) return denied("Check the original payment.", 409);
  if (submit || preview) {
    if (db.summary().pending || history.read().pending || trades.read().pending) return denied("Check the previous transaction.", 409);
    if (submit) trades.start(body);
  } else if (!trade && writing && trades.read().pending) return denied("Check the pending sale or reversal.", 409);
  const recovery = operations && body.action === "recover";
  const journalled = operations && !["local", "status", "invoices", "recover"].includes(body.action);
  if (operations) {
    if (body.action === "local") return json({ data: history.read() });
    if (recovery && (!history.read().pending || history.read().pending?.key !== body.key)) return denied("Check the original operation.", 409);
    if (journalled) {
      if (db.summary().pending || history.read().pending) return denied("Resolve the outstanding receipt first.", 409);
      history.start(body);
    }
  }

  return (reply: Response, value: any) => {
    if (officeWrite || officeCheck) {
      if (reply.ok) desk.resolve(value.data, officeCheck);
      else if (officeWrite && definiteRejection(reply.status)) desk.reject(body.key);
    }
    if (stockWrite || stockCheck) {
      if (reply.ok) inventory.resolve(value.data, stockCheck);
      else if (stockWrite && definiteRejection(reply.status)) inventory.reject(body.key);
    }
    if (trade && (submit || check)) {
      if (reply.ok) trades.resolve(value.data, check);
      else if (submit && definiteRejection(reply.status)) trades.reject(body.key);
    }
    if (operations && (journalled || recovery)) {
      if (reply.ok) history.resolve(value.data, recovery);
      else if (journalled && definiteRejection(reply.status)) history.reject(body.key);
    }
  };
}
