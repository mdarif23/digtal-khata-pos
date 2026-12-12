import { describe, expect, it } from "vitest";
import { recallDraft, recoveryScenario, suggestClaim } from "./batchDecisions";

const batch = { productName: "Juice", manufacturer: "Orchard", manufacturerLotNumber: "A42",
  quantityRemaining: 10, quarantinedQuantity: 2, recalled: false, daysRemaining: 40 };

describe("batch decisions", () => {
  it("limits a quality claim to held units and suppresses duplicates", () => {
    expect(suggestClaim(batch,true,0)?.units).toBe(2);
    expect(suggestClaim(batch,false,0)).toBeNull();
    expect(suggestClaim(batch,true,1)).toBeNull();
    expect(suggestClaim({...batch,quantityRemaining:0},true,0)).toBeNull();
  });
  it("prioritizes a lot recall and distinguishes inclusive dates", () => {
    expect(suggestClaim({...batch,recalled:true},true,0)?.units).toBe(10);
    const available = {...batch,quarantinedQuantity:0};
    expect(suggestClaim(available,true,0)).toBeNull();
    expect(suggestClaim({...available,daysRemaining:0},true,0)?.reason).toBe("Expires today");
    expect(suggestClaim({...batch,daysRemaining:-1},true,0)?.units).toBe(10);
  });
  it("only drafts for an identified recall", () => {
    expect(recallDraft(batch,"INV")).toBeNull();
    expect(recallDraft({...batch,recalled:true,manufacturerLotNumber:null},"INV")).toBeNull();
    expect(recallDraft({...batch,recalled:true},"INV")).toMatch(/INV.*Orchard Juice.*A42/);
  });
  it("accounts for discounts on units that would sell anyway", () => {
    expect(recoveryScenario(90,30,10,0).incremental).toBe(-10);
    expect(recoveryScenario(90,30,10,10)).toEqual({incremental:0,breakEven:10,avoidedWriteOff:6});
    expect(recoveryScenario(90,30,10,100)).toEqual({incremental:90,breakEven:10,avoidedWriteOff:60});
    expect(recoveryScenario(0,0,0,0).breakEven).toBeNull();
  });
});
