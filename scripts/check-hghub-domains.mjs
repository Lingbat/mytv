import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const REQUIRED_PIANKU_ROOTS = [
  "v11.wsyzym3u8.com",
  "v13.wsyzym3u8.com",
  "v14.wsyzym3u8.com",
  "v15.wsyzym3u8.com",
  "jimaoys96.com",
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertHosts(hosts, label) {
  assert(Array.isArray(hosts) && hosts.length > 0, `${label} must be a non-empty array`);
  assert(new Set(hosts).size === hosts.length, `${label} contains duplicate hosts`);
  for (const host of hosts) {
    assert(typeof host === "string" && DOMAIN_PATTERN.test(host), `${label} contains invalid host`);
    assert(!host.includes("*") && !host.includes("/"), `${label} must contain exact hostnames`);
  }
}

export function validateHghubDomains(config) {
  assert(config && typeof config === "object", "HGhub domain config must be an object");
  assert(config.version === 1, "Unsupported HGhub domain config version");
  assertHosts(config.betaCspHosts, "betaCspHosts");
  assert(config.betaCspHosts.length === 14, "betaCspHosts must contain exactly 14 hosts");
  assert(config.ecsMediaHosts && typeof config.ecsMediaHosts === "object", "ecsMediaHosts must be an object");

  const beta = new Set(config.betaCspHosts);
  for (const [source, hosts] of Object.entries(config.ecsMediaHosts)) {
    assert(source.trim() !== "", "ECS source name must not be empty");
    assertHosts(hosts, `ecsMediaHosts.${source}`);
    for (const host of hosts) assert(beta.has(host), `ECS host is missing from betaCspHosts: ${host}`);
  }

  const pianku = config.ecsMediaHosts["pianku.source"];
  assert(pianku, "Missing pianku.source ECS fragment");
  for (const host of REQUIRED_PIANKU_ROOTS) assert(pianku.includes(host), `Missing Pianku root host: ${host}`);
  assert(pianku.length === REQUIRED_PIANKU_ROOTS.length, "Unexpected Pianku root");
  assert(Object.keys(config.ecsMediaHosts).sort().join(",") === "girigiri.source,jisu.source,pianku.source", "Unexpected ECS provider set");
  const privateHosts = config.privateMediaHosts?.["private-09"];
  assertHosts(privateHosts, "private-09");
  assert(Object.keys(config.privateMediaHosts).length === 1 && privateHosts.length === 1 &&
    privateHosts[0] === "2612.v155p.com" && beta.has(privateHosts[0]), "Unreviewed private domain");
  assert(!Object.values(config.ecsMediaHosts).flat().includes(privateHosts[0]), "Private origin in ordinary registry");
  return config;
}

export async function readHghubDomains(filename = new URL("./hghub-domains.json", import.meta.url)) {
  return validateHghubDomains(JSON.parse(await readFile(filename, "utf8")));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await readHghubDomains();
  console.log("HGhub domain config is valid");
}
