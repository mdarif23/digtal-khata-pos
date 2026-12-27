const { test } = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

// Run the compiled main and preload together. Only synthetic Electron objects,
// a temporary register and a fixed allowlist of Node modules are reachable.
test("only a signed-in, authorized register can send one label to its assigned queue", t => runRegister(t, false));
test("closing first setup settles info without a vault write or printer discovery", t => runRegister(t, true));
test("packaged lab menu gates notices by catalog, supports snooze and stops polling on close", async t => {
  for (const cpus of [1,2]) await runRegister(t, false, cpus);
});

async function runRegister(t, earlyClose, cpus) {
  const dir = mkdtempSync(join(tmpdir(), "ezpos-label-ipc-"));
  if (!earlyClose) writeFileSync(join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "test" } }));
  let printerQueries = 0, quitRequested = false;
  const build = join(__dirname, "../build");
  const loaded = Promise.withResolvers();
  const events = {}, handles = {}, sync = {}, output = [], probes = [];
  const frame = { url: "" };
  const sender = { mainFrame: frame, setWindowOpenHandler() {}, on() {},
    getPrintersAsync: async () => { printerQueries++; return [{name:"Receipt"}, {name:"Labels"}]; } };
  const event = () => ({ sender, senderFrame: frame });
  let menu, poll;
  if (cpus) writeFileSync(join(dir,"package.json"), JSON.stringify({
    name:"ezpos-desktop-d01-lab", ezposAppId:"com.ezpos.pilot.d01",
  }));
  const app = {
    isPackaged: !!cpus, getAppPath: () => dir, setAppUserModelId() {},
    requestSingleInstanceLock: () => true, whenReady: async () => {},
    getPath: () => dir, getVersion: () => cpus ? "0.9.1-d01.3" : "lab", on: (name, fn) => events[name] = fn,
    quit: () => { quitRequested = true; loaded.reject(Error("Startup failed")); },
  };
  t.after(() => {
    events["will-quit"]?.();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  let api, status = "ready";
  const electron = {
    app, protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    session: { defaultSession: { on() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text),
      decryptString: data => data.toString() },
    dialog: { showErrorBox: (_, text) => loaded.reject(Error(text)) },
    Menu: { buildFromTemplate: items => items, setApplicationMenu(items) { menu=items; } },
    BrowserWindow: class {
      constructor({show, webPreferences}) {
        this.webContents = show === false && !webPreferences?.preload ? {
          ...sender, executeJavaScript: async () => true,
          print(options, done) { output.push(options); done(true); },
        } : sender;
      }
      on(name, fn) { if (this.webContents === sender) events[name] = fn; }
      show() {}
      destroy() {}
      async loadURL(url) {
        if (this.webContents === sender) { frame.url = url; loaded.resolve(); }
      }
    },
    ipcMain: { handle: (name, fn) => handles[name] = fn, on: (name, fn) => sync[name] = fn },
    ipcRenderer: {
      sendSync(name) { const e = event(); sync[name](e); return e.returnValue; },
      invoke: (name, ...args) => handles[name](event(), ...args),
    },
    contextBridge: { exposeInMainWorld: (_, value) => api = value },
  };
  const target = { businessId: 2, locationId: 3, terminalId: 4 };
  const permissions = ["products.view", "products.print_labels", "pos.create_sale"];
  const profile = { user:{id:1}, location:{id:3}, terminalId:4, accessMode:"full",
    businesses:[{ businessId:2, permissions }], baskets:true };
  let live = profile;
  async function fetch(url, options) {
    const path = new URL(url).pathname;
    if (path === "/api/store/profile") return Response.json({ windowsPilot:true });
    if (path === "/api/auth/device/login") {
      const { installationId } = JSON.parse(options.body);
      const now = Date.now();
      return Response.json({ data:{ sessionId:10, accessToken:"access", refreshToken:"refresh",
        snapshot:{ ...target, installationId, platform:"windows", userId:1, destination:"cloud",
          issuedAt:now, expiresAt:now+60000, accessMode:"full", canSell:false, permissions } } });
    }
    assert.equal(path, "/api/auth/device/register");
    if (!live) throw Error("offline");
    return Response.json({ data:live });
  }
  function run(file) {
    runInNewContext(readFileSync(join(build, file + ".cjs"), "utf8"), {
      __dirname:build, Buffer, URL, Response, Request, Headers, fetch, AbortController, AbortSignal, performance, structuredClone, setTimeout, clearTimeout,
      process:{ argv:[], platform:"win32", arch:"x64", env:{SystemRoot:"synthetic"} }, location:new URL(frame.url || "about:blank"),
      setInterval(fn) { poll=fn; return 1; }, clearInterval() { poll=undefined; },
      require(name) {
        if (name === "electron") return electron;
        if (name === "node:os") return { availableParallelism: () => cpus };
        if (name === "node:child_process") return { execFile(_path, _args, opts, callback) {
          const {EZPOS_HEALTH_QUEUE:Name,EZPOS_PAPER_PORT:port}=opts.env;
          probes.push(Name);
          assert.equal(port,Name==="Receipt"?"USB001":"");
          callback(null, JSON.stringify([{Name, Port:"USB001", Usb:"present",
            State:port || status==="ready"?"Normal":"PaperOut",Roll:status==="ready"?18:126}]));
        } };
        assert.ok(["node:crypto","node:fs","node:fs/promises","node:path","node:sqlite","node:timers/promises","node:util"].includes(name), name);
        return require(name);
      },
    });
  }
  run("main");
  await loaded.promise;
  if (cpus) {
    const { labCatalog } = await import("@ezpos/pos-core");
    const candidate=labCatalog.find(row=>row.platform==="windows-x64");
    if (candidate && candidate.expires>Date.now()) {
      assert.equal(menu.at(-1).label, cpus===1 ? "One CPU · experimental" : "Lab update deferred");
      menu.at(-1).submenu[1].click();
      poll();
    }
    assert.equal(menu.length,3);
    events.closed();
    assert.equal(poll,undefined);
    assert.equal(printerQueries,0);
    return;
  }
  run("preload");
  const setup = api;
  if (earlyClose) {
    const pending = setup.info();
    events.close();
    assert.equal(await pending, undefined);
    assert.equal(printerQueries, 0);
    assert.equal(existsSync(join(dir, "device.bin")), false);
    assert.equal(existsSync(join(dir, "device.bin.tmp")), false);
    events["window-all-closed"]();
    assert.equal(quitRequested, true);
    return;
  }
  await setup.info();
  await setup.printer("Receipt", 58);
  assert.equal((await setup.info()).autoDrawer, false);
  await assert.rejects(setup.printer("Receipt",58,"",null,"false"));
  await assert.rejects(setup.printer("Receipt", 80, "Receipt"));
  await assert.rejects(setup.printer("Receipt", 80, "Missing"));
  assert.equal((await setup.info()).width, 58);
  await setup.printer("Receipt", 80, "Labels");
  const sensor={queue:"Receipt",port:"USB001",usbModel:"VID_1234&PID_5678"};
  for (const bad of [{queue:"Labels"},{port:"LPT1"},{usbModel:"invalid"}])
    await assert.rejects(setup.printer("Receipt",80,"Labels",{...sensor,...bad}));
  await setup.printer("Receipt",80,"Labels",sensor,true);
  await setup.printer("Receipt", 58);
  assert.equal((await setup.info()).autoDrawer,true);
  assert.equal((await setup.info()).receiptPaperSensor.port, "USB001");
  assert.equal((await setup.info()).labelPrinter, "Labels");
  await setup.printer("Receipt", 58, "");
  assert.equal((await setup.info()).labelPrinter, undefined);
  await setup.printer("Labels",80,"Receipt");
  assert.equal((await setup.info()).autoDrawer,false);
  assert.equal((await setup.info()).receiptPaperSensor,undefined);
  await setup.printer("Receipt",80,"Labels",sensor);
  await setup.printer("Receipt",80,"Labels",null);
  assert.equal((await setup.info()).receiptPaperSensor,undefined);
  await setup.printer("Receipt",80,"Labels",sensor,true);
  const bitmap = Buffer.alloc(49*296, 0x55).toString("base64");
  await assert.rejects(handles.printLabel(event(), bitmap), /Untrusted/);
  await setup.login({ ...target, origin:"https://register.example.test", reconciled:true,
    email:"cashier@example.test", password:"test" });
  run("preload");
  assert.equal(api.autoDrawer,false, "cashier lacks drawer permission");
  await assert.rejects(setup.printer("Receipt", 80, ""), /Untrusted/);
  await assert.rejects(handles.printLabel({...event(),senderFrame:{...frame}},bitmap), /Untrusted/);
  for (live of [null, {...profile, terminalId:5}, {...profile, accessMode:"readonly"},
    {...profile, businesses:[{businessId:2, permissions:["products.view"]}]}]) {
    await assert.rejects(api.printLabel(bitmap), /UNAVAILABLE/);
  }
  live = profile;
  await assert.rejects(api.printLabel("bad bitmap"), /UNAVAILABLE/);
  assert.deepEqual(probes, []);
  status = "paper_out";
  await assert.rejects(api.printLabel(bitmap), /PAPER_OUT/);
  assert.equal(output.length, 0);
  status = "ready";
  const job = api.printLabel(bitmap, "Receipt", 50);
  await assert.rejects(api.printLabel(bitmap), /BUSY/);
  await job;
  assert.deepEqual(probes, ["Labels","Labels"]);
  assert.deepEqual(output.map(job => [job.deviceName,job.copies]), [["Labels",1]]);
  status="paper_out";
  await assert.rejects(api.counterDocument("print","test"),/PAPER_OUT/);
  assert.equal(output.length,1);
  status="ready";
  await api.counterDocument("print","test");
  assert.equal(output[1].deviceName,"Receipt");
  events.close();
  events["window-all-closed"]();
  assert.equal(quitRequested, true);
}
