import { build } from "esbuild";
for (const [name, file] of Object.entries({ main:"main/index", preload:"preload/index", journal:"main/journal" })) {
  await build({ entryPoints:["src/"+file+".ts"], outfile:"build/"+name+".cjs", bundle:true,
    format:"cjs", platform:"node", target:"node24", external:["electron"] });
}
