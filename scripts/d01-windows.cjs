// electron-builder input for a disposable checkout. Never claim the pilot
// protocol or let Electron resolve userData to the existing pilot profile.
const { build } = require("../apps/desktop/package.json");
const { lab, name } = require("./d01-identity.json");
const productName = lab.name;
const icon = "resources/ezpos.ico";

module.exports = {
  ...build,
  appId: lab.desktopId,
  productName,
  // NSIS derives its updater directory from package name, independently of appId.
  extraMetadata: { name: "ezpos-desktop-d01-lab", productName, version: lab.desktopVersion, ezposAppId: lab.desktopId, description: name + " Windows register · D01 Lab" },
  win: { ...build.win, icon, signAndEditExecutable: true, signExecutable: false },
  nsis: { ...build.nsis, installerIcon: icon, uninstallerIcon: icon, installerHeaderIcon: icon },
  protocols: [],
  directories: { output: "dist-d01" },
  artifactName: "ezPos-D01-lab-x64.exe",
  publish: null,
};
