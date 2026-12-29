// Render the A bridge from the tested shared implementation. No secrets in the artifact.
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./worker.mjs", import.meta.url), "utf8");
const beta = "http://localhost:17896/v1/";
if (src.split(beta).length !== 2) throw new Error("Review bridge upstream before building live");
process.stdout.write(src.replace(beta, "http://localhost:17897/v1/"));
