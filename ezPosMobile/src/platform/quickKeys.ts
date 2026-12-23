export type QuickKey={variantId:number;label:string;color:string;sortOrder:number};
export function changeQuickKeys(keys:QuickKey[],change:
  {action:"pin";id:number;name:string}|{action:"remove"|"first";index:number}) {
  const draft=keys.slice();
  if(change.action==="pin"){
    if(!Number.isSafeInteger(change.id) || change.id<1 || keys.length>=60 ||
      keys.some(key=>key.variantId===change.id) || !change.name.trim()) return keys;
    // Truncate without splitting a surrogate pair. Server limit uses UTF-16.
    const label=change.name.trim().slice(0,40).replace(/[\uD800-\uDBFF]$/,"").trim();
    draft.push({variantId:change.id,label,color:"teal",sortOrder:keys.length});
  }else{
    if(!Number.isInteger(change.index)||change.index<0||change.index>=keys.length) return keys;
    const [item]=draft.splice(change.index,1);
    if(change.action==="first") draft.unshift(item!);
  }
  return draft.map((key,sortOrder)=>({...key,sortOrder}));
}
