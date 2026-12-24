import { CustomerPanel } from "../CustomerPanel";
import { Button, Field } from "../ui";
import type { RegisterView } from "./view";

export function CustomerPages({ model, button }: RegisterView) {
  const {
    api, summary, bn, t, busy, page, state, setOffers, customer, chooseBuyer, details, customers,
    setCustomers, name, setName, setQuote, shift, go, run, viewCustomer, buyAgain,
  } = model;
  return (
    <>
      {page==="customerDetails" && customer && details && <CustomerPanel
        customer={customer} data={details} currency={summary.currency} bn={bn} busy={busy}
        back={()=>go("cart")} refresh={viewCustomer} buy={buyAgain}
        offers={id=>run(async()=>{
          if(!shift || !state?.pricing || api.disconnected) return;
          const matching=(await api.bundles(shift.id)).filter(o=>o.id===id);
          if(!matching.length) throw Error(t("Refresh current offers.","অফার হালনাগাদ করুন।"));
          setOffers(matching);go("offers");
        })}/>}
      {page === "customers" ? (
        <>
          <Field
            label={t("Customer name or phone", "নাম বা ফোন")}
            value={name}
            onChangeText={setName}
            returnKeyType="search"
            onSubmitEditing={() =>
              run(async () => setCustomers(await api.customers(name)))
            }
          />
          {button(t("Search", "খুঁজুন"), () =>
            run(async () => setCustomers(await api.customers(name))),
          )}
          {button(
            t("Walk-in", "সাধারণ ক্রেতা"),
            () => {
              setQuote(undefined);
              chooseBuyer(null);
              go("cart");
            },
            true,
          )}
          {customers.map((c) => (
            <Button
              key={c.id}
              title={c.name + " · " + (c.suffix || "#" + c.id)}
              quiet
              onPress={() => {
                setQuote(undefined);
                chooseBuyer(c);
                go("cart");
              }}
            />
          ))}
          {button(t("Cancel", "বাতিল"), () => go("cart"), true)}
        </>
      ) : null}

    </>
  );
}
