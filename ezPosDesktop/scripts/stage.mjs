import { cpSync, readFileSync, writeFileSync } from "node:fs";
const dest = "build/ui";
cpSync("src/shell","build/shell",{recursive:true});
writeFileSync(dest+"/config.js", 'window.ezposConfig={apiUrl:"/api",checkoutMode:"shared"};');
if (!readFileSync(dest+"/index.html","utf8").includes("/assets/")) throw Error("Missing compiled POS");

const font="node_modules/@fontsource-variable/noto-sans-bengali/";
cpSync(font+"files/noto-sans-bengali-bengali-wght-normal.woff2","build/shell/bangla.woff2");
cpSync(font+"LICENSE","build/shell/Bangla-LICENSE.txt");
