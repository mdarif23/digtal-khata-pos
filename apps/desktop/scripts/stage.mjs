import { cpSync, readFileSync, writeFileSync } from "node:fs";
const dest = "build/ui";
cpSync("src/shell","build/shell",{recursive:true});
const shell = "build/shell/index.html";
const mark = readFileSync(dest + "/favicon.svg").toString("base64");
const setup = readFileSync(shell, "utf8").replace("__EZPOS_MARK__", "data:image/svg+xml;base64," + mark);
writeFileSync(shell, process.env.EZPOS_PACKAGING_EDITION === "D01"
  ? setup.replace("WINDOWS PILOT", "WINDOWS · D01 LAB").replace("ezPos · Windows register", "ezPos D01 Lab · Windows register")
  : setup);
writeFileSync(dest+"/config.js", 'window.ezposConfig={apiUrl:"/api",checkoutMode:"shared"};');
if (!readFileSync(dest+"/index.html","utf8").includes("/assets/")) throw Error("Missing compiled POS");

const font="node_modules/@fontsource-variable/noto-sans-bengali/";
cpSync(font+"files/noto-sans-bengali-bengali-wght-normal.woff2","build/shell/bangla.woff2");
cpSync(font+"LICENSE","build/shell/Bangla-LICENSE.txt");
