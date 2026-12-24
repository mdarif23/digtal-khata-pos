import { headers } from "next/headers";
export async function language() {
  return (await headers()).get("x-ez-language") === "bn";
}
