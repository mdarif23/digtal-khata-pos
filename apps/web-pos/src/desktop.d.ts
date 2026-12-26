// Available only in the sandboxed, packaged register. No generic IPC or SQL.
interface Window {
  ezposDesktop?: {
    readonly tracking?:boolean;
    readonly customerLookup?:boolean;
    readonly offlineEnabled?:boolean;
    offlineCash(cmd:unknown): Promise<import("@ezpos/pos-core").offlineCash.Slot[]>;
    readonly advanced?:boolean;
    readonly delivery?:boolean;
    readonly pricing?:boolean;
    readonly baskets?:boolean;
    readonly deskTools?:boolean;
    readonly officeTools?:boolean;
    readonly stockTools?:boolean;
    readonly tradeTools?:boolean;
    readonly cashTools?:boolean;
    readonly counter?:{handoff:boolean;scanner:boolean};
    readonly terminalId: number;
    readonly autoDrawer?: boolean;
    draft(): Promise<{cart:import("./features/pos/types/cart.types").CartType[]; checkoutIdempotencyKey:string|null}|null>;
    saveCart(cart:unknown[], key:string|null): Promise<void>;
    checkpointCart?(cart:unknown[],key:string|null):boolean;
    recovery?():Promise<{
      sale:boolean;foreignSale:boolean;register:boolean;trade:boolean;stock:boolean;office:boolean;
      reserved:number;offline:number;
    }>;
    pending(): Promise<import("./features/pos/offline/cartPersistence").SavedCheckout|null>;
    freeze(record:unknown, cart:unknown[]): Promise<void>;
    finish(id:string, applied:boolean): Promise<void>;
    counterDocument(mode:"copy"|"print",body:string):Promise<void>;
    print(saleId:number,copy:boolean):Promise<void>;
    printLabel?(bitmap:string):Promise<void>;
    lock(): Promise<void>;
  };
}
