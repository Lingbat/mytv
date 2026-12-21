import { HttpError } from "./http";
import { safeFetchText } from "./safe-fetch";
import { fetchXmlCatalogue, isXmlCatalogUrl } from "./xml-catalog";

const CATEGORY_TIMEOUT_MS = 4_000;
const CATEGORY_MAX_BYTES = 1024 * 1024;
const MAX_CATEGORIES = 300;
const MAX_CATEGORY_NAME_LENGTH = 80;

const EXCLUDED_COMPACT_PATTERN =
  /伦理|理论|成人|情色|色情|写真|福利|三级|里番|解说|预告|擦边|两性|受限|限制级|禁片|午夜|18禁|(?:^|[^a-z0-9])r18(?:$|[^a-z0-9])|(?:^|[^a-z0-9])av(?:$|[^a-z0-9])/i;

interface RawCategory {
  id: string;
  name: string;
  parentId: string;
  excluded: boolean;
}

interface CategoryNode {
  id: string;
  name: string;
  parentIds: Set<string>;
}

function cleanText(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  if (typeof value === "number" && !Number.isFinite(value)) return "";
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|#160|#x0*a0);/gi, " ")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Normalized positive integer ID as a decimal string, or null when invalid. */
function positiveId(value: unknown): string | null {
  let digits: string;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    digits = String(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[0-9]+$/.test(trimmed)) return null;
    digits = trimmed.replace(/^0+/, "");
  } else {
    return null;
  }
  if (!digits) return null;
  if (digits.length > 16) return null;
  const numeric = Number(digits);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return null;
  return String(numeric);
}

/**
 * Categories that must stay outside normal browsing. Callers use this for
 * upstream labels too, so keep the normalization identical to list parsing.
 */
export function isExcludedType(value: unknown): boolean {
  const cleaned = cleanText(value);
  if (!cleaned) return false;
  const normalized = cleaned.normalize("NFKC").toLowerCase();
  if (/(?:^|\D)18\s*\+\s*(?:$|\D)/.test(normalized)) return true;
  const compact = normalized.replace(/[\s\p{P}\p{S}]+/gu, "");
  return EXCLUDED_COMPACT_PATTERN.test(compact);
}

function categoryRows(payload: unknown): unknown[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const rows = (payload as { class?: unknown }).class;
  return Array.isArray(rows) ? rows : [];
}

function parseNode(value: unknown): RawCategory | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const id = positiveId(row.type_id);
  const fullName = cleanText(row.type_name);
  if (!id || !fullName) return null;
  const parentId = positiveId(row.type_pid) ?? "";
  const name = Array.from(fullName).slice(0, MAX_CATEGORY_NAME_LENGTH).join("");
  return { id, name, parentId, excluded: isExcludedType(fullName) };
}

/**
 * Read the native category list from a MacCMS `?ac=list` response. Explicit
 * XML endpoints use the bounded XML collector and go through the same parent
 * graph and restricted-category filtering as JSON responses.
 *
 * Every valid row participates in the parent graph before filtering. In normal
 * browsing a restricted label therefore excludes its descendants even when
 * another row reuses the same ID with a harmless name or a different parent.
 * The private section opts in explicitly after a live PIN grant is verified.
 */
export async function readCategories(base: string, allowRestricted = false): Promise<Array<{
  id: string;
  name: string;
  parentId: string;
}>> {
  let endpoint: URL;
  try {
    endpoint = new URL(base.trim());
  } catch {
    return [];
  }

  let rows: unknown[];
  if (isXmlCatalogUrl(endpoint)) {
    try {
      const parsed = await fetchXmlCatalogue(base, { ac: "list" }, { timeoutMs: CATEGORY_TIMEOUT_MS });
      rows = parsed.categories.map((item) => ({
        type_id: item.id,
        type_name: item.name,
        ...(item.parentId ? { type_pid: item.parentId } : {}),
      }));
    } catch (error) {
      // Match the JSON path: a structurally invalid catalogue yields no
      // categories, while transport and size failures stay visible to callers.
      if (error instanceof HttpError && error.status === 422) return [];
      throw error;
    }
  } else {
    endpoint.searchParams.set("ac", "list");
    endpoint.hash = "";

    const fetched = await safeFetchText(endpoint.toString(), {
      httpsOnly: true,
      timeoutMs: CATEGORY_TIMEOUT_MS,
      maxRedirects: 0,
      maxBytes: CATEGORY_MAX_BYTES,
    });

    let payload: unknown;
    try {
      payload = JSON.parse(fetched.text.replace(/^\uFEFF/, ""));
    } catch {
      return [];
    }
    rows = categoryRows(payload);
  }

  const nodes = new Map<string, CategoryNode>();
  const excluded = new Set<string>();

  for (const raw of rows) {
    const parsed = parseNode(raw);
    if (!parsed) continue;
    if (!allowRestricted && parsed.excluded) excluded.add(parsed.id);
    const existing = nodes.get(parsed.id);
    if (existing) {
      if (parsed.parentId) existing.parentIds.add(parsed.parentId);
      continue;
    }
    nodes.set(parsed.id, {
      id: parsed.id,
      name: parsed.name,
      parentIds: new Set(parsed.parentId ? [parsed.parentId] : []),
    });
  }

  const children = new Map<string, string[]>();
  for (const node of nodes.values()) {
    for (const parentId of node.parentIds) {
      const list = children.get(parentId);
      if (list) list.push(node.id);
      else children.set(parentId, [node.id]);
    }
  }

  // Propagate restricted ancestors through the complete graph. The seen set
  // bounds cycles and repeated parent links without recursion.
  const queue = [...excluded];
  for (let index = 0; index < queue.length; index += 1) {
    for (const childId of children.get(queue[index]) ?? []) {
      if (excluded.has(childId)) continue;
      excluded.add(childId);
      queue.push(childId);
    }
  }

  const result: Array<{ id: string; name: string; parentId: string }> = [];
  for (const node of nodes.values()) {
    if (excluded.has(node.id)) continue;
    result.push({
      id: node.id,
      name: node.name,
      parentId: node.parentIds.values().next().value ?? "",
    });
    if (result.length >= MAX_CATEGORIES) break;
  }
  return result;
}
