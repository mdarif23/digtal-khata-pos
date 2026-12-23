export type DeskClient={key:()=>string;send:<T>(body:unknown)=>Promise<T>};
type Screen={id:number;name:string;connected:boolean};
type Menu={
  demand:boolean;stock:boolean;manage:boolean;setup:boolean;display:boolean;
  alerts:{id:number;title:string}[];screens:Screen[];
};

// Keep notifications, pairing codes and drafts in memory for this register view only.
export class DeskPanel {
  private api: DeskClient;
  private update:()=>void;
  private retry?:{key:string;name:string;quantity:number};
  private bn:boolean;
  menu:Menu|null=null;
  code="";
  until=0;
  busy=false;
  message="";
  error="";
  name="";
  quantity="1";
  confirm:number|null=null;
  constructor(api:DeskClient,bn:boolean,update:()=>void){
    this.api=api;this.bn=bn;this.update=update;
  }
  setLanguage(bn:boolean){
    if(this.bn===bn) return;
    this.bn=bn;
    this.message="";
    if(this.error) this.error=this.menu ? this.text("Give a product name and 1–9999 whole units.","পণ্যের নাম ও ১–৯৯৯৯ এর মধ্যে পূর্ণ সংখ্যা দিন।") : this.text("Check connection and access. Refresh before retrying.","সংযোগ ও অনুমতি পরীক্ষা করে আবার রিফ্রেশ করুন।");
    this.update();
  }
  text(en:string,bn:string){return this.bn?bn:en;}
  private async run(task:()=>Promise<void>){
    if(this.busy) return;
    this.busy=true;this.error="";this.message="";this.update();
    try{await task();}
    catch{
      this.menu=null;this.code="";this.confirm=null;
      this.error=this.text("Check connection and access. Refresh before retrying.","সংযোগ ও অনুমতি পরীক্ষা করে আবার রিফ্রেশ করুন।");
    }finally{this.busy=false;this.update();}
  }
  private async load(){
    const menu=await this.api.send<Menu>({action:"status"});
    if(!menu || !Array.isArray(menu.screens) || !Array.isArray(menu.alerts)) throw Error();
    this.menu=menu;
    this.confirm=null;
    if(!menu.display || this.until<=Date.now()) this.code="";
  }
  refresh(){return this.run(()=>this.load());}
  expire(){
    if(this.until<=Date.now()){this.code="";this.update();}
  }
  request(){
    return this.run(async()=>{
      const name=this.name.trim(),digits=this.quantity.trim().replace(/[০-৯]/g,c=>String(c.charCodeAt(0)-0x09e6));
      const quantity=/^\d{1,4}$/.test(digits)?Number(digits):0;
      if(!this.menu?.demand || !name || name.length>100 || !Number.isInteger(quantity) || quantity<1 || quantity>9999){
        this.error=this.text("Give a product name and 1–9999 whole units.","পণ্যের নাম ও ১–৯৯৯৯ এর মধ্যে পূর্ণ সংখ্যা দিন।");return;
      }
      if(this.retry?.name!==name || this.retry.quantity!==quantity) this.retry={name,quantity,key:this.api.key()};
      const receipt=await this.api.send<{saved:boolean}>({action:"request",...this.retry});
      if(!receipt.saved) throw Error();
      delete this.retry;
      this.name="";this.quantity="1";
      this.message=this.text("Request saved. Stock is unchanged.","অনুরোধ সংরক্ষিত। মজুত অপরিবর্তিত।");
    });
  }
  read(id:number){
    return this.run(async()=>{
      await this.api.send({action:"read",id});
      await this.load();
    });
  }
  pair(){
    return this.run(async()=>{
      this.code="";
      const result=await this.api.send<{code:string;expiresAt:string}>({action:"pair"});
      if(!/^[A-Z0-9]{8}$/.test(result.code) || !Number.isFinite(Date.parse(result.expiresAt))) throw Error();
      this.code=result.code;this.until=Date.parse(result.expiresAt);
    });
  }
  screen(id:number,action:"revoke"|"show"|"clear",total?:number){
    return this.run(async()=>{
      if(action==="revoke" && this.confirm!==id){this.confirm=id;return;}
      this.confirm=null;
      if(action==="show" && (!total || total<=0 || !Number.isFinite(total))) throw Error();
      const result=await this.api.send<{delivered?:boolean;revoked?:boolean}>({action,id,...(action==="show" && {total})});
      if(action==="revoke"){
        await this.load();
        this.message=this.text("Display unpaired.","ডিসপ্লে বিচ্ছিন্ন।");
      }else this.message=!result.delivered?this.text("No screen connected.","কোনো ডিসপ্লে সংযুক্ত নেই।"):
        action==="show"?this.text("Total sent for 30 seconds.","৩০ সেকেন্ডের জন্য মোট পাঠানো হয়েছে।"):
        this.text("Display cleared.","ডিসপ্লে পরিষ্কার করা হয়েছে।");
    });
  }
}
