import { readHghubDomains } from "./check-hghub-domains.mjs";

const config = await readHghubDomains();
const args = process.argv.slice(2);
const targetIndex = args.indexOf("--target");
const target = targetIndex >= 0 ? args[targetIndex + 1] : "csp";

if (target === "csp") {
  console.log(JSON.stringify({ mediaHosts: config.betaCspHosts }, null, 2));
} else if (target === "ecs") {
  const sourceIndex = args.indexOf("--source");
  const source = sourceIndex >= 0 ? args[sourceIndex + 1] : "";
  const entries = { ...config.ecsMediaHosts, ...config.privateMediaHosts };
  if (!source || !Object.hasOwn(entries, source)) throw new Error(`Unknown ECS source: ${source || "(missing --source)"}`);
  console.log(JSON.stringify({ source, mediaHosts: entries[source] }, null, 2));
} else {
  throw new Error(`Unknown target: ${target}`);
}
