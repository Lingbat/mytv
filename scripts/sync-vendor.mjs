import { copyFile, mkdir } from "node:fs/promises";

const target = new URL("../public/assets/vendor/", import.meta.url);
await mkdir(target, { recursive: true });
await copyFile(
  new URL("../node_modules/hls.js/dist/hls.min.js", import.meta.url),
  new URL("hls.min.js", target),
);
console.log("Copied hls.js to public/assets/vendor/hls.min.js");

