import type {OutboxEntry} from "./db.js";

// Different purposes cannot consume each other's encrypted data.
type Purpose="queue"|"resume";
const text=new TextEncoder();
const header=(purpose:Purpose)=>text.encode("ezpos-v1-"+purpose);
async function derive(passphrase:string,salt:Uint8Array<ArrayBuffer>){
  if(passphrase.length<16 || passphrase.length>256)throw Error("Use 16–256 characters.");
  const base=await crypto.subtle.importKey("raw",text.encode(passphrase),"PBKDF2",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"PBKDF2",salt,iterations:600000,hash:"SHA-256"},base,
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
export async function protect(value:unknown,passphrase:string,purpose:Purpose){
  const input=text.encode(JSON.stringify(value));
  if(input.length>32*1024*1024)throw Error("Use assisted recovery for a large queue.");
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
  const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:header(purpose)},
    await derive(passphrase,salt),input);
  const file=new Uint8Array(28+encrypted.byteLength);
  file.set(salt);file.set(iv,16);file.set(new Uint8Array(encrypted),28);
  return file;
}
export async function unlock(bytes:Uint8Array,passphrase:string,purpose:Purpose):Promise<unknown>{
  if(bytes.length<45||bytes.length>32*1024*1024+44)throw Error("Invalid protected file.");
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.slice(16,28),additionalData:header(purpose)},
    await derive(passphrase,bytes.slice(0,16)),bytes.slice(28));
  return JSON.parse(new TextDecoder().decode(plain));
}

export function queueCopy(entries:OutboxEntry[],scope:string,destination:string){
  if(!/^outbox:[1-9]\d*:[1-9]\d*:l[1-9]\d*:t[1-9]\d*$/.test(scope))throw Error("Verify counter.");
  const rows=entries.filter(row=>row.status!=="synced");
  if(!rows.length||rows.some(row=>row.scope!==scope||row.destination!==destination || !row.clientSaleId)
     ||new Set(rows.map(row=>row.clientSaleId)).size!==rows.length)throw Error("Check receipt scope or duplicate.");
  return {version:1,scope,destination,rows};
}

// Inspect only. A local file cannot authorize stock allocation, payment or replay.
export function compareQueue(data:unknown,existing:OutboxEntry[],scope:string,destination:string){
  const copy=data as ReturnType<typeof queueCopy>;
  if(copy?.version!==1||copy.scope!==scope||copy.destination!==destination||!Array.isArray(copy.rows))
    throw Error("Wrong counter or destination.");
  const {rows}=queueCopy(copy.rows,scope,destination);
  if(rows.length!==copy.rows.length)throw Error("Unexpected settled record.");
  const current=new Map(existing.map(row=>[row.clientSaleId,row]));
  const missing:string[]=[],conflicts:string[]=[];
  for(const row of rows){
    const entry=current.get(row.clientSaleId);
    if(!entry)missing.push(row.clientSaleId);
    else if(entry.destination!==destination||JSON.stringify(entry.payload)!==JSON.stringify(row.payload))conflicts.push(row.clientSaleId);
  }
  return {matched:rows.length-missing.length-conflicts.length,missing,conflicts};
}
