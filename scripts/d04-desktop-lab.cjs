// Rehearse extracted Windows applications, never execute the NSIS installers.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { _electron } = require(
  require.resolve("playwright", {
    paths: [path.resolve(__dirname, "../apps/web-pos")],
  }),
);
const lab = path.resolve(__dirname, "../../lab");
const [zip, first, second] = process.argv.slice(2);
function pin(file, hash) {
  assert(path.isAbsolute(file) && fs.lstatSync(file).isFile());
  assert.equal(
    createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex")
      .toUpperCase(),
    hash,
  );
}
assert(process.platform === "win32" && fs.lstatSync(lab).isDirectory());
pin(zip, "223B873C50380FE9A39F1A22B6ABF8D46DB506E1C08D08312902F6F3CD1F7AC3");
pin(first, "51C380C7BAD73D87275D3BDC086B0049A69EC46168BCE692EC2F880BBF3F933A");
pin(second, "42DA0CE4B4D0ED352ECD22EC25E89E5E3F7850B8A0087A62E694DDB2BB3D011E");
const base = fs.mkdtempSync(path.join(lab, "D04-desktop-"));
for (const [i, file] of [first, second].entries()) {
  const dest = path.join(base, "w" + (i + 1));
  execFileSync(zip, ["x", file, "-o" + dest, "-y"], {
    windowsHide: true,
    cwd: base,
  });
}
const profile = path.join(base, "profile");
const env = {
  ...process.env,
  APPDATA: path.join(base, "roaming"),
  LOCALAPPDATA: path.join(base, "local"),
};
for (const dir of [profile, env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(dir);
const dbPath = path.join(profile, "register.sqlite");
(async () => {
  console.log(base);

  for (const [index, num] of [1, 2, 1].entries()) {
    const exe = path.join(base, "w" + num, "ezPos D01 Lab.exe");
    const app = await _electron.launch({
      executablePath: exe,
      cwd: path.dirname(exe),
      env,
      args: ["--user-data-dir=" + profile, "--disable-gpu"],
      timeout: 30000,
    });
    try {
      const info = await app.evaluate(({ app }) => [
        app.getPath("userData"),
        app.getName(),
        app.getVersion(),
      ]);
      console.log(info);
      assert.equal(info[0], profile);
      assert.equal(info[1], "ezPos D01 Lab");
      assert.equal(info[2], "0.9.1-d01." + num);
      const page = await app.firstWindow({ timeout: 15000 });
      await page.waitForURL("ezpos://setup/", { timeout: 15000 });
      await page.locator("body").waitFor();
      assert((await page.locator("body").innerText()).length > 30);
      await page.screenshot({
        path: path.join(base, "stage" + index + ".png"),
      });
    } finally {
      await app.close();
    }
    assert(fs.existsSync(dbPath));
    const db = new DatabaseSync(dbPath);
    try {
      if (!index)
        db.exec(
          "create table d04_probe(id text primary key);insert into d04_probe values('lab-only')",
        );
      assert.equal(db.prepare("select id from d04_probe").get().id, "lab-only");
      assert.equal(
        db.prepare("pragma integrity_check").get().integrity_check,
        "ok",
      );
      assert.equal(
        db.prepare("select count(*) as n from operations").get().n,
        0,
      );
      console.log("stage", index, "setup and journal OK");
    } finally {
      db.close();
    }
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
