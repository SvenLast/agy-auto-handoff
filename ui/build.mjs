import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcHtml = fs.readFileSync(path.join(__dirname, "src", "template.html"), "utf8");

const result = await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "app.mjs")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2020"],
  write: false,
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const finalHtml = srcHtml.replace("/*__APP_BUNDLE__*/", jsCode);

const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });
const outPath = path.join(distDir, "console.html");
fs.writeFileSync(outPath, finalHtml, "utf8");
console.log(`Built ${outPath} (${(Buffer.byteLength(finalHtml, "utf8") / 1024).toFixed(1)} KB)`);
