import { createRequire } from "node:module";
import { validateHghubDomains } from "./check-hghub-domains.mjs";

const require = createRequire(import.meta.url);
const DOMAIN_CONFIG = validateHghubDomains(require("./hghub-domains.json"));

const CSP_RULE = "media-src 'self' blob:; connect-src 'self';";
const MAX_ORIGINS_LENGTH = 1200;
const MAX_CSP_LINE_LENGTH = 4096;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Add explicitly configured HGhub media domains to the existing CSP.
 * Empty configuration keeps the same-origin default exactly as supplied.
 * @param {string} headers
 * @param {string | undefined | null} configuredHosts
 * @returns {string}
 */
export function withHghubMediaHosts(headers, configuredHosts) {
  if (typeof headers !== "string") throw new TypeError("Invalid headers content");
  if (typeof configuredHosts !== "string" || configuredHosts.trim() === "") return headers;

  const hosts = configuredHosts.split(",").map((value) => {
    const host = value.trim().toLowerCase();
    if (
      !host ||
      host.length > 253 ||
      !DOMAIN.test(host) ||
      /\.(?:local|localhost|internal)$/.test(host)
    ) {
      throw new Error("Invalid HGhub media host");
    }
    return `https://${host}`;
  });
  const origins = [...new Set(hosts)].join(" ");
  if (origins.length > MAX_ORIGINS_LENGTH) throw new Error("HGhub media host list is too long");

  const first = headers.indexOf(CSP_RULE);
  if (first < 0 || headers.indexOf(CSP_RULE, first + CSP_RULE.length) >= 0) {
    throw new Error("Unexpected media policy");
  }
  const replacement = `media-src 'self' blob: ${origins}; connect-src 'self' ${origins};`;
  const updated = headers.replace(CSP_RULE, replacement);
  const cspLine = updated.split(/\r?\n/).find((line) => line.includes("Content-Security-Policy:"));
  if (!cspLine || cspLine.length > MAX_CSP_LINE_LENGTH) throw new Error("HGhub CSP line is too long");
  return updated;
}

// Reviewed root, redirect and segment hosts are kept in one shared config.
export const BETA_HOSTS = DOMAIN_CONFIG.betaCspHosts;

export function withBetaMediaHosts(headers) {
  if (new Set(BETA_HOSTS).size !== 14) throw new Error("Incomplete beta host list");
  const result = withHghubMediaHosts(headers, BETA_HOSTS.join(","));
  const policies = result.split(/\r?\n/).filter(line => /^\s*Content-Security-Policy:/i.test(line));
  if (policies.length !== 1) throw new Error("Expected one beta CSP");
  for (const directive of ["media-src", "connect-src"]) {
    const rules = policies[0].split(";").map(rule => rule.trim().split(/\s+/))
      .filter(([name]) => name === directive);
    if (rules.length !== 1 || !BETA_HOSTS.every(host => rules[0].includes("https://" + host))) {
      throw new Error("Incomplete beta CSP for " + directive);
    }
  }
  return result;
}
