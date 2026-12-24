import type { StorefrontProduct } from "./backend";

export function preferredVariant(product: Pick<StorefrontProduct, "variants">) {
  const available = product.variants.filter((v) => v.availability > 0);
  return available.find((v) => v.isDefault) ?? available[0] ?? product.variants[0];
}

export function coversAddress(areas: string[], city: string, area: string) {
  const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const keys = [normalize(city), normalize(area)];
  return areas.some((a) => !!normalize(a) && keys.includes(normalize(a)));
}

export function bestZone(zones:{id:number;areas:string[]}[],city:string,area:string,thana:string){
 const norm=(s:string)=>s.normalize("NFKC").trim().replace(/\s+/g," ").toLowerCase();
 const d=norm(city);
 const rank=(list:string[])=>Math.max(0,...list.map(a=>{
 const v=norm(a);if(!d||!v)return 0;
 if(area&&v===d+"/"+norm(area))return 6;
 if(v===norm(area))return 5;
 if(v===norm(thana))return 4;
 if(v===d)return 3;
 if(v==="outside dhaka"&&d!=="dhaka"&&d!=="ঢাকা")return 2;
 return v==="*"?1:0;
 }));
 return zones.filter(z=>rank(z.areas)>0).sort((a,b)=>rank(b.areas)-rank(a.areas)||a.id-b.id)[0]?.id;
}
