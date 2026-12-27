// Offline rehearsal pair. Keep the existing lab identity and profile on both builds.
const lab = require("./d01-windows.cjs");
const build = process.env.EZPOS_D04_BUILD;
if (!["3", "4"].includes(build)) throw Error("Choose D04 lab build 3 or 4");
module.exports = {
  ...lab,
  extraMetadata: { ...lab.extraMetadata, version: "0.9.1-d01." + build },
  directories: { output: "dist-d04-" + build },
  artifactName: "ezPos-D04-lab-" + build + "-x64.exe",
};
