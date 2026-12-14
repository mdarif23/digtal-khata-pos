import Cart from "./cart";
import { sandbox } from "./sandbox";

export const dynamic = "force-dynamic";

export default async function Shop() {
  const catalog = await sandbox("products").catch(() => null);
  const product = catalog?.products?.[0];
  const item = product?.variants?.[0];
  return (
    <main>
      <header>
        <strong>Paper shop</strong>
        <span>ezPos sandbox</span>
      </header>
      {item?.id === 1 ? (
        <>
          <div className="art" aria-hidden="true">
            <div>
              NOTES
              <br />
              01
            </div>
          </div>
          <h1>{product.name}</h1>
          <p>
            BDT {item.price} each · {item.available} left in this sandbox
          </p>
          <Cart available={item.available} />
        </>
      ) : (
        <>
          <h1>Connect your sample shop</h1>
          <p>
            Check the API address and sandbox key in .env.local, then restart
            the shop. Enable product read and order read and write access.
          </p>
          <a href="/">Try again</a>
        </>
      )}
      <footer>
        Fictional orders only. No money is collected and nothing ships.
      </footer>
    </main>
  );
}
