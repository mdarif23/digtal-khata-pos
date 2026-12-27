// D01 build 2 only. Use temporary lab trust. Never install a certificate.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createHash, randomBytes, X509Certificate } = require("node:crypto");
const { createRequire } = require("node:module");
const config = require("./d01-windows.cjs");
const desktop = path.resolve(__dirname, "../apps/desktop");
const inventoryHash = "BBD0DAB1CAC0044327D21CBF643C0277A18CAC7BDD3268C35FDD9F35A1E73847";
const toolHash = "32ECE0A7EB31BD0D16343269C35039E243F012D944EA23617ADF56D847572D34";
const [mode, tool, output, input, manifest, extracted] = process.argv.slice(2);
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase();
assert(process.platform === "win32" && ["sign", "verify"].includes(mode));
assert(path.isAbsolute(tool) && hash(tool) === toolHash, "Expected osslsigncode 2.16 Windows amd64");
const dir = mode === "sign" ? path.join(fs.realpathSync(path.dirname(output)), path.basename(output)) : fs.realpathSync(output);
const relative = path.relative(fs.realpathSync(path.resolve(__dirname, "..")), dir);
assert(relative.startsWith(".." + path.sep) || path.isAbsolute(relative), "Use a separate external lab directory");
const payload = path.join(dir, "payload");
const pkg = path.join(dir, "package");
const exe = path.join(payload, config.productName + ".exe");
const installer = path.join(pkg, "ezPos-D02-lab-x64.exe");
const uninstaller = path.join(dir, "uninstaller.exe");
const cert = path.join(dir, "test-cert.pem");
const pfx = path.join(dir, "temporary.pfx");
const sha = () => new X509Certificate(fs.readFileSync(cert)).fingerprint256.replaceAll(":", "");

function invoke(program, args, stdin) {
  const result = spawnSync(program, args, { input: stdin, windowsHide: true, cwd: dir, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stdout + result.stderr);
  return result.stdout;
}

function verify(file, pin) {
  assert.equal(sha(), pin, "Wrong test certificate");
  return invoke(tool, ["verify", "-CAfile", cert, "-require-leaf-hash", "sha256:" + pin, "-in", file]);
}

function checkOutputs(pin) {
  const files = [exe, uninstaller, installer];
  for (const file of files) verify(file, pin);
  return files.map(file => ({ file: path.relative(dir, file), sha256: hash(file) }));
}

function inventory() {
  const bytes = fs.readFileSync(manifest);
  assert.equal(createHash("sha256").update(bytes).digest("hex").toUpperCase(), inventoryHash, "Wrong D01 inventory");
  const rows = bytes.toString("utf8").trim().split(/\r?\n/);
  assert.equal(rows.length, 73);
  return rows.map(row => {
    const [, name, expected] = /^(.+) ([0-9A-F]{64})$/.exec(row);
    return [name, expected];
  });
}

function copyBaseline() {
  for (const [name, expected] of inventory()) {
    const target = path.join(payload, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(input, name), target, fs.constants.COPYFILE_EXCL);
    assert.equal(hash(target), expected, "Wrong D01 input " + name);
  }
}

function verifyPayload() {
  const root = fs.realpathSync(extracted);
  assert.notEqual(root, fs.realpathSync(payload), "Supply a separate extraction of the installer");
  const expected = new Map(inventory());
  expected.set(path.basename(exe), hash(exe));
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  for (const file of files) {
    if (file.isDirectory()) continue;
    assert(file.isFile(), "Unexpected linked entry");
    const full = path.join(file.parentPath, file.name);
    const name = path.relative(root, full);
    assert.equal(hash(full), expected.get(name), "Unexpected or changed installer entry " + name);
    expected.delete(name);
  }
  assert.equal(expected.size, 0, "Incomplete installer extraction");
}

// The random passphrase travels over standard input, never the command line.
// The ephemeral key is not inserted into the current user's certificate stores.
const makeCert = `
$ErrorActionPreference = 'Stop'
$password = [Console]::ReadLine()
$rsa = [System.Security.Cryptography.RSA]::Create(3072)
$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  'CN=ezPos D02 LAB ONLY', $rsa, 'SHA256', [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$eku = [System.Security.Cryptography.OidCollection]::new()
$null = $eku.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
$req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku,$true))
$req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature',$true))
$req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
$now = [DateTimeOffset]::UtcNow
$leaf = $req.CreateSelfSigned($now.AddMinutes(-5),$now.AddDays(2))
[IO.File]::WriteAllText('test-cert.pem', $leaf.ExportCertificatePem())
[IO.File]::WriteAllBytes('temporary.pfx', $leaf.Export('Pfx', $password))
$leaf.Dispose()
$rsa.Dispose()
`;

async function sign() {
  assert(!fs.existsSync(dir), "Use a fresh lab directory");
  fs.mkdirSync(dir);
  copyBaseline();
  const { build, Platform, Arch } = createRequire(path.join(desktop, "package.json"))("electron-builder");
  for (const key of Object.keys(process.env)) {
    if (/^(WIN_)?CSC_|^AZURE_|^GH_TOKEN$|^GITHUB_TOKEN$/i.test(key)) delete process.env[key];
  }
  fs.mkdirSync(pkg);
  process.env.TEMP = process.env.TMP = path.join(dir, "tmp");
  fs.mkdirSync(process.env.TEMP);
  const secret = Buffer.from(randomBytes(32).toString("hex") + "\n");
  try {
    invoke(process.env.D02_PWSH || "pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", makeCert], secret);
    const pin = sha();
    const signed = new Set();
    const temporary = installer.replace(/\.exe$/, ".__uninstaller.exe");
    function signFile(file) {
      assert([exe, temporary, installer].includes(file) && !signed.has(file), "Unexpected signing target " + file);
      assert(fs.lstatSync(file).isFile());
      const next = file + ".signed";
      invoke(tool, ["sign", "-pkcs12", pfx, "-readpass", "-", "-h", "sha256",
        "-n", "ezPos D02 LAB ONLY", "-in", file, "-out", next], secret);
      verify(next, pin);
      fs.renameSync(next, file);
      if (file === temporary) fs.copyFileSync(file, uninstaller, fs.constants.COPYFILE_EXCL);
      signed.add(file);
    }
    signFile(exe);
    assert.throws(() => verify(path.join(input, path.basename(exe)), pin));
    await build({
      projectDir: desktop, prepackaged: payload, publish: "never",
      targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
      config: {
        ...config, directories: { output: pkg }, artifactName: path.basename(installer),
        forceCodeSigning: true,
        win: { ...config.win, signExecutable: true, signExts: ["!elevate.exe"],
          signtoolOptions: { signingHashAlgorithms: ["sha256"], sign: async task => {
            assert.equal(task.hash, "sha256");
            signFile(path.resolve(task.path));
          } },
        },
      },
    });
    assert.equal(signed.size, 3, "Signing step skipped");
    const record = { channel: "lab", published: false, timestamped: false, certSha256: pin, files: checkOutputs(pin) };
    fs.writeFileSync(path.join(dir, "windows.json"), JSON.stringify(record, null, 2), { flag: "wx" });
    console.log("D02 lab signatures verified", pin);
  } finally {
    secret.fill(0);
    if (fs.existsSync(pfx)) fs.unlinkSync(pfx);
  }
}

if (mode === "sign") sign().catch(error => { console.error(error.message); process.exitCode = 1; });
else {
  const verified = checkOutputs(input);
  verifyPayload();
  console.log("Verified 73 extracted files and three lab signatures", verified);
}
