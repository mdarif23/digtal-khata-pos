import { describe, expect, it } from "vitest";
import { tokensToStyle, getSkin } from "../src/lib/theme";

describe("theme token conversion", () => {
  it("maps known tokens to CSS variables", () => {
    const style = tokensToStyle({
      primaryColor: "#123456",
      fontHeading: "playfair",
      radius: "lg",
      containerWidth: "wide",
    }) as Record<string, string>;
    expect(style["--sf-primary"]).toBe("#123456");
    expect(style["--sf-font-heading"]).toContain("Playfair");
    expect(style["--sf-radius"]).toBe("1rem");
    expect(style["--sf-container"]).toBe("84rem");
  });

  it("falls back to defaults for missing/unknown values", () => {
    const style = tokensToStyle({}) as Record<string, string>;
    expect(style["--sf-primary"]).toBe("#16a34a");
    const unknown = tokensToStyle({ fontBody: "comic-sans" }) as Record<string, string>;
    expect(unknown["--sf-font-body"]).toContain("system-ui");
  });
});

describe("theme skins", () => {
  it("returns launch skins and a generic fallback", () => {
    expect(getSkin("aura-fashion").headingClass).toContain("uppercase");
    expect(getSkin("nonexistent-theme").headingClass.length).toBeGreaterThan(0);
  });
});

it("preserves legible text on custom store and action backgrounds",()=>{
 const dark=tokensToStyle({primaryColor:"#111",backgroundColor:"#000000",textColor:"#222222"}) as Record<string,string>;
 expect(dark["--sf-on-primary"]).toBe("#ffffff");
 expect(dark["--sf-text"]).toBe("#ffffff");
 const light=tokensToStyle({primaryColor:"#ffddcc"}) as Record<string,string>;
 expect(light["--sf-on-primary"]).toBe("#000000");
});
