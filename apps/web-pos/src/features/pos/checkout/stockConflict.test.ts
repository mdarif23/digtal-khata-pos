import { describe, expect, it } from "vitest";
import { shortageMessage } from "./stockConflict";
import type { CartType } from "../types/cart.types";

const cart = [{name:"Green tea", variants:[{id:8}]}] as CartType[];
const shortage = {code:"POS_STOCK_SHORTAGE", details:{variantId:8,available:0}};
function failure(data: unknown, status = 404) {
  return {isAxiosError:true, response:{status,data}};
}
describe("checkout stock rejection", () => {
  it("names the item in both languages and suggests a correction", () => {
    expect(shortageMessage(failure(shortage),cart,false)).toContain("Green tea is out of stock");
    expect(shortageMessage(failure(shortage),cart,true)).toContain("Green tea স্টকে নেই");
    expect(shortageMessage(failure({...shortage,details:{variantId:8,available:1.25}},409),cart,false)).toContain("1.25");
  });
  it("accepts only the exact old server message on a definite rejection", () => {
    const data = {message:"Insufficient stock for variant 8. Available: 0"};
    expect(shortageMessage(failure(data),cart,false)).toContain("Remove it");
    for (const status of [401,403,408,425,429,500,503])
      expect(shortageMessage(failure(data,status),cart,false)).toBeUndefined();
    for (const value of [new Error(), failure({message:"Not found"}), failure({code:"OTHER",...data}),
      failure({...shortage,details:{variantId:8,available:NaN}}),failure({message:data.message+"?"})])
      expect(shortageMessage(value,cart,false)).toBeUndefined();
  });
});
