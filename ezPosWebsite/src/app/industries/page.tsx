import { Directory } from "@/components/marketing/sections";
import { Closing } from "@/components/marketing/sections";

export default async function Page() {
  return (
    <div className="market">
      <section className="wrap">
        <Directory industries />
      </section>
      <Closing />
    </div>
  );
}
