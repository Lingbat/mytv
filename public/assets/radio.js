// Lightweight radio browser view. Catalog metadata is rendered with text nodes
// only; playback, leases and media elements remain owned by AudioSession.

const SCOPES = new Set(['recommended', 'domestic', 'global', 'city', 'category', 'favorites', 'recent']);
const DOMESTIC_GEO_RE = /(北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆|香港|澳门|台湾)/;
const ONLINE_SEARCH_DEBOUNCE_MS = 350;
const ONLINE_SEARCH_LIMIT = 16;
const ONLINE_SEARCH_TIMEOUT_MS = 8000;
const AUTO_REFRESH_MS = 5 * 60 * 1000;
const HEALTH_CHECK_CLIENT_TIMEOUT_MS = 12000;

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = value => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};
const firstText = (...values) => {
  for (const value of values) {
    const next = text(value);
    if (next) return next;
  }
  return '';
};
const normKey = value => text(value).toLocaleLowerCase();
const uniqueText = values => {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const item = text(value);
    if (!item) continue;
    const key = item.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
};
const firstArray = (...values) => values.find(Array.isArray) || [];
const arrayValues = (...values) => values.flatMap(value => Array.isArray(value) ? value : []);

function splitTokens(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(splitTokens);
  if (typeof value === 'string') {
    return value.split(/[,，、|]/).map(part => part.trim()).filter(Boolean).map(label => ({ key: label, label }));
  }
  if (isObject(value)) {
    const key = firstText(value.id, value.key, value.value, value.slug, value.code);
    const label = firstText(value.label, value.name, value.title, value.displayName, value.value, value.id, value.key);
    if (!key && !label) return [];
    return [{ key: key || label, label: label || key }];
  }
  const scalar = text(value);
  return scalar ? [{ key: scalar, label: scalar }] : [];
}

function parseFacetList(value) {
  const raw = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let key = '';
    let label = '';
    if (typeof item === 'string' || typeof item === 'number') {
      key = label = text(item);
    } else if (isObject(item)) {
      key = firstText(item.id, item.key, item.value, item.code, item.slug, item.name, item.label, item.title);
      label = firstText(item.label, item.name, item.title, item.displayName, item.value, item.id, item.key);
    }
    if (!key || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label });
  }
  return out;
}

function parseCountryList(value) {
  const raw = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let code = '';
    let label = '';
    if (isObject(item)) {
      code = firstText(item.code, item.countryCode, item.cc).toUpperCase();
      label = firstText(item.name, item.label, item.title, item.countryName, item.value, code);
      if (!code) {
        const candidate = firstText(item.key, item.id, item.slug);
        if (/^[a-z]{2}$/i.test(candidate)) code = candidate.toUpperCase();
      }
    } else {
      const rawText = text(item);
      if (/^[a-z]{2}$/i.test(rawText)) {
        code = rawText.toUpperCase();
        label = rawText.toUpperCase();
      } else {
        label = rawText;
      }
    }
    if (!label && code) label = code;
    if (!label) continue;
    const key = code || label;
    const dedupe = normKey(key);
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({ key, code, label });
  }
  return out;
}

function findCountryOption(options, value) {
  const raw = text(value);
  if (!raw) return null;
  const upper = raw.toUpperCase();
  const normalized = normKey(raw);
  return options.find(option => option.code && option.code.toUpperCase() === upper)
    || options.find(option => normKey(option.key) === normalized || normKey(option.label) === normalized)
    || null;
}

function resolveCountryCode(value, codeByName) {
  const raw = text(value);
  if (!raw) return '';
  const mapped = codeByName.get(normKey(raw));
  if (mapped) return mapped;
  return /^[a-z]{2,8}$/i.test(raw) ? raw.toUpperCase() : '';
}

function mergeCountryOptions(...lists) {
  const out = [];
  const byCode = new Map();
  const byLabel = new Map();
  for (const list of lists) {
    for (const option of list || []) {
      if (!isObject(option)) continue;
      const code = text(option.code).toUpperCase();
      const label = text(option.label) || text(option.name) || code;
      if (!label) continue;
      const normalized = normKey(label);
      const existing = (code && byCode.get(code)) || byLabel.get(normalized) || null;
      if (existing) {
        if (!existing.code && code) {
          existing.code = code;
          existing.key = code;
          byCode.set(code, existing);
        }
        if ((!existing.label || existing.label === existing.code) && label) existing.label = label;
        continue;
      }
      const next = { key: code || text(option.key) || label, code, label };
      out.push(next);
      if (code) byCode.set(code, next);
      byLabel.set(normalized, next);
      if (next.key !== label) byLabel.set(normKey(next.key), next);
    }
  }
  return out;
}

function mergeTextOptions(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const option of list || []) {
      if (!isObject(option)) continue;
      const key = text(option.key);
      const label = text(option.label) || key;
      const dedupe = normKey(key || label);
      if (!dedupe || seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ key: key || label, label });
    }
  }
  return out;
}

function normalizeFacetsPayload(payload) {
  const roots = [payload, payload?.data, payload?.facets, payload?.result].filter(isObject);
  return {
    countries: mergeCountryOptions(parseCountryList(arrayValues(...roots.map(root => root.countries)))),
    languages: mergeTextOptions(parseFacetList(arrayValues(...roots.map(root => root.languages)))),
    categories: mergeTextOptions(parseFacetList(arrayValues(...roots.map(root => root.genres), ...roots.map(root => root.categories)))),
  };
}

function sanitizePublicMessage(value, fallback = '') {
  const raw = firstText(value);
  if (!raw) return fallback;
  return raw
    .replace(/(?:https?:)?\/\/[^\s"'<>]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) || fallback;
}

function buildAliasMap(options) {
  const aliases = new Map();
  const put = (value, key) => {
    const normalized = normKey(value);
    if (normalized && key && !aliases.has(normalized)) aliases.set(normalized, key);
  };
  for (const option of options) {
    put(option.key, option.key);
    put(option.label, option.key);
  }
  return aliases;
}

function addOption(options, aliases, token) {
  const candidates = [token.key, token.label].map(normKey).filter(Boolean);
  let key = '';
  for (const candidate of candidates) {
    if (aliases.has(candidate)) {
      key = aliases.get(candidate);
      break;
    }
  }
  if (!key) {
    const label = token.label || token.key;
    const existing = options.find(option => normKey(option.key) === normKey(label) || normKey(option.label) === normKey(label));
    if (existing) key = existing.key;
    else {
      key = label;
      options.push({ key, label });
    }
  }
  for (const candidate of [token.key, token.label, key]) {
    const normalized = normKey(candidate);
    if (normalized && !aliases.has(normalized)) aliases.set(normalized, key);
  }
  return key;
}

function optionLabel(options, key) {
  return options.find(option => option.key === key)?.label || key;
}

function resolveDisplayValue(options, aliases, value) {
  const raw = text(value);
  if (!raw) return '';
  const key = aliases.get(normKey(raw));
  return key ? optionLabel(options, key) : raw;
}

function safeArtworkUrl(value) {
  const raw = text(value);
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.startsWith('//') || raw.includes('\\')) return '';
  if (!raw.startsWith('/')) return '';
  if (/^(?:javascript|data|vbscript|file|blob):/i.test(raw)) return '';
  return raw;
}

function formatFrequency(value) {
  if (Array.isArray(value)) return value.map(item => formatFrequency(item)).filter(Boolean).join(' / ');
  if (isObject(value)) {
    const direct = firstText(value.label, value.display, value.text);
    if (direct) return direct;
    const amount = firstText(value.value, value.amount, value.frequency, value.number);
    const unit = firstText(value.unit, value.unitLabel);
    return [amount, unit].filter(Boolean).join(' ');
  }
  return text(value);
}

function formatCodec(value) {
  const codec = text(value);
  if (!codec) return '';
  return /^[a-z0-9+_.-]{2,10}$/i.test(codec) ? codec.toUpperCase() : codec;
}

function formatBitrate(stream) {
  if (!isObject(stream)) return '';
  if (stream.bitrateKbps !== undefined && stream.bitrateKbps !== null && stream.bitrateKbps !== '') {
    const amount = Number(stream.bitrateKbps);
    return Number.isFinite(amount) && amount > 0 ? `${amount} kbps` : '';
  }
  if (stream.kbps !== undefined && stream.kbps !== null && stream.kbps !== '') {
    const amount = Number(stream.kbps);
    return Number.isFinite(amount) && amount > 0 ? `${amount} kbps` : '';
  }
  const generic = text(stream.bitrate);
  if (!generic) return '';
  if (/kbps|kb\/s/i.test(generic)) return generic;
  const amount = Number(generic);
  return Number.isFinite(amount) && amount > 0 ? `${amount} kbps` : generic;
}

function streamSummary(item) {
  const rawStreams = Array.isArray(item.streams) ? item.streams : Array.isArray(item.lines) ? item.lines : null;
  const streams = rawStreams
    ? rawStreams.filter(stream => stream !== null && stream !== undefined && !(isObject(stream) && (stream.enabled === false || stream.disabled === true)))
    : [];
  let lineCount = streams.length;
  if (!rawStreams) {
    const explicit = Number(item.streamCount ?? item.lineCount);
    if (Number.isInteger(explicit) && explicit > 0) lineCount = explicit;
  }
  const primary = streams.find(stream => isObject(stream) && (stream.default === true || stream.isDefault === true || stream.selected === true))
    || streams.find(stream => isObject(stream) && (text(stream.codec) || text(stream.audioCodec) || stream.bitrateKbps !== undefined || stream.kbps !== undefined || text(stream.bitrate)));
  return {
    codec: formatCodec(primary?.codec ?? primary?.audioCodec),
    bitrate: formatBitrate(primary),
    lineCount: lineCount > 0 ? lineCount : 0,
  };
}

function normalizeCatalog(payload) {
  const roots = [payload, payload?.data, payload?.catalog, payload?.result].filter(isObject);
  const rawItems = firstArray(
    payload,
    ...roots.flatMap(root => [root.items, root.stations, root.radios, root.list]),
  );
  const facetRoots = roots.flatMap(root => [root.facets, root.filters]).filter(isObject);
  const countryCodeByName = new Map();
  const countryNameByCode = new Map();
  const scanCountry = raw => {
    if (!isObject(raw)) return;
    const base = isObject(raw.item) ? raw.item : isObject(raw.station) ? raw.station : raw;
    const metadata = isObject(raw.metadata) ? raw.metadata : {};
    const meta = isObject(raw.meta) ? raw.meta : {};
    const sources = [raw, base, meta, metadata];
    const pickText = (...keys) => {
      for (const key of keys) for (const source of sources) {
        const value = text(source?.[key]);
        if (value) return value;
      }
      return '';
    };
    const rawCode = pickText('countryCode', 'country_code', 'cc');
    const rawName = pickText('countryName', 'country');
    const code = /^[a-z]{2,8}$/i.test(rawCode) ? rawCode.toUpperCase() : '';
    if (rawName) {
      if (code || !countryCodeByName.has(normKey(rawName))) countryCodeByName.set(normKey(rawName), code);
    }
    if (code) countryNameByCode.set(code, rawName || countryNameByCode.get(code) || code);
  };
  for (const raw of rawItems) scanCountry(raw);

  const rawCountryFacets = arrayValues(
    ...facetRoots.map(f => f.countries),
    ...facetRoots.map(f => f.regions),
    ...roots.map(r => r.countries),
    ...roots.map(r => r.regions),
  );
  const parsedCountries = parseCountryList(rawCountryFacets).map(option => {
    const code = option.code || resolveCountryCode(option.label, countryCodeByName);
    const label = option.label || countryNameByCode.get(code) || code;
    return { key: code || label, code, label };
  });
  const stationCountries = [];
  for (const [code, name] of countryNameByCode) stationCountries.push({ key: code, code, label: name || code });
  for (const [name, code] of countryCodeByName) {
    if (code) stationCountries.push({ key: code, code, label: name });
  }
  const regions = mergeCountryOptions(parsedCountries, stationCountries);
  const languages = mergeTextOptions(parseFacetList(arrayValues(
    ...facetRoots.map(f => f.languages),
    ...roots.map(r => r.languages),
  )));
  const categories = mergeTextOptions(parseFacetList(arrayValues(
    ...facetRoots.map(f => f.categories),
    ...facetRoots.map(f => f.genres),
    ...roots.map(r => r.categories),
    ...roots.map(r => r.genres),
  )));
  const cities = parseFacetList(arrayValues(
    ...facetRoots.map(f => f.cities),
    ...roots.map(r => r.cities),
  ));
  const regionAliases = buildAliasMap(regions);
  for (const [name, code] of countryCodeByName) {
    if (!code) continue;
    const option = regions.find(item => item.code === code);
    if (option) regionAliases.set(normKey(name), option.key);
  }
  const categoryAliases = buildAliasMap(categories);
  const cityAliases = buildAliasMap(cities);
  const entries = [];
  const seenIds = new Set();

  for (const raw of rawItems) {
    if (!isObject(raw)) continue;
    const base = isObject(raw.item) ? raw.item : isObject(raw.station) ? raw.station : raw;
    const metadata = isObject(raw.metadata) ? raw.metadata : {};
    const meta = isObject(raw.meta) ? raw.meta : {};
    const sources = [raw, base, meta, metadata];
    const pickText = (...keys) => {
      for (const key of keys) for (const source of sources) {
        const value = text(source?.[key]);
        if (value) return value;
      }
      return '';
    };
    const pickValue = (...keys) => {
      for (const key of keys) for (const source of sources) {
        const value = source?.[key];
        if (value !== undefined && value !== null && value !== '') return value;
      }
      return undefined;
    };
    const id = firstText(pickText('id'), pickText('stationId'), pickText('itemId'), pickText('sourceItemId'));
    const title = firstText(pickText('title'), pickText('name'));
    if (!id || !title || seenIds.has(id)) continue;
    seenIds.add(id);

    const rawCountryCode = pickText('countryCode', 'country_code', 'cc');
    const countryCode = /^[a-z]{2,8}$/i.test(rawCountryCode)
      ? rawCountryCode.toUpperCase()
      : resolveCountryCode(rawCountryCode, countryCodeByName);
    const countryName = pickText('countryName', 'country');
    const regionName = pickText('region', 'regionName', 'area');
    const rawGeo = uniqueText([countryCode, countryName, regionName]);
    const regionKeys = [];
    let countryOption = countryCode ? findCountryOption(regions, countryCode) : findCountryOption(regions, countryName);
    if (!countryOption && (countryCode || countryName)) {
      countryOption = {
        key: countryCode || countryName,
        code: countryCode,
        label: countryName || countryCode,
      };
      regions.push(countryOption);
      regionAliases.set(normKey(countryOption.key), countryOption.key);
      regionAliases.set(normKey(countryOption.label), countryOption.key);
    }
    if (countryOption?.key && !regionKeys.includes(countryOption.key)) regionKeys.push(countryOption.key);
    const explicitRegionKey = regionAliases.get(normKey(regionName));
    if (explicitRegionKey && !regionKeys.includes(explicitRegionKey)) regionKeys.push(explicitRegionKey);
    if (!countryOption && !regionKeys.length && rawGeo.length) {
      const primaryLabel = regionName || countryName || countryCode;
      if (primaryLabel) {
        const existing = regions.find(option => normKey(option.key) === normKey(primaryLabel) || normKey(option.label) === normKey(primaryLabel));
        if (existing && !regionKeys.includes(existing.key)) regionKeys.push(existing.key);
      }
    }

    const rawCity = pickText('city', 'cityName');
    let cityKey = '';
    let cityLabel = '';
    if (rawCity) {
      cityKey = cityAliases.get(normKey(rawCity)) || '';
      if (!cityKey) {
        const existing = cities.find(option => normKey(option.key) === normKey(rawCity) || normKey(option.label) === normKey(rawCity));
        if (existing) cityKey = existing.key;
        else {
          cityKey = rawCity;
          cities.push({ key: cityKey, label: rawCity });
        }
      }
      cityLabel = optionLabel(cities, cityKey);
      cityAliases.set(normKey(rawCity), cityKey);
      cityAliases.set(normKey(cityKey), cityKey);
      cityAliases.set(normKey(cityLabel), cityKey);
    }

    const categoryKeys = [];
    const categoryLabels = [];
    const categoryTokens = [];
    for (const field of ['categoryNames', 'categoryName', 'categories', 'category', 'categoryId', 'genres', 'genre']) {
      const value = pickValue(field);
      if (value !== undefined) categoryTokens.push(...splitTokens(value));
    }
    for (const token of categoryTokens) {
      const key = addOption(categories, categoryAliases, token);
      if (!categoryKeys.includes(key)) categoryKeys.push(key);
      const label = optionLabel(categories, key);
      if (label && !categoryLabels.includes(label)) categoryLabels.push(label);
    }

    const genreTokens = splitTokens(pickValue('genres', 'genre'));
    const tags = uniqueText([
      ...splitTokens(pickValue('tags', 'tag', 'keywords')).map(token => token.label),
      ...genreTokens.map(token => token.label),
    ]);
    const languages = uniqueText(splitTokens(pickValue('languages', 'language', 'languageNames')).map(token => token.label));
    const frequencyBase = formatFrequency(pickValue('frequency', 'frequencyLabel', 'freq'));
    const band = pickText('band');
    let frequency = frequencyBase;
    if (!frequency) {
      const mhz = pickText('frequencyMhz');
      if (mhz) frequency = `${mhz} MHz`;
    }
    if (band && frequency && !normKey(frequency).includes(normKey(band))) frequency = `${band} ${frequency}`;
    else if (!frequency && band) frequency = band;

    const displayRegionValues = [];
    if (countryName) displayRegionValues.push(countryOption?.label || resolveDisplayValue(regions, regionAliases, countryName));
    if (regionName) displayRegionValues.push(resolveDisplayValue(regions, regionAliases, regionName));
    if (!displayRegionValues.length && (countryCode || rawCountryCode)) {
      displayRegionValues.push(countryOption?.label || resolveDisplayValue(regions, regionAliases, countryCode || rawCountryCode) || countryCode || rawCountryCode);
    }
    const regionText = uniqueText(displayRegionValues).join(' · ');
    const summary = streamSummary({
      streams: pickValue('streams', 'lines'),
      streamCount: pickValue('streamCount', 'lineCount'),
    });
    const geoText = [...rawGeo, regionText].filter(Boolean).join(' ').toLocaleLowerCase();
    const explicitScope = normKey(pickText('scope', 'areaScope'));
    const domestic = ['CN', 'CHN', 'CHINA'].includes(countryCode.toUpperCase())
      || ['domestic', 'cn', 'china', '国内'].includes(explicitScope)
      || /(中国|国内|china)/i.test(geoText)
      || DOMESTIC_GEO_RE.test(geoText);
    const hasGeo = Boolean(rawGeo.length || regionText);
    const global = hasGeo && !domestic;
    const artwork = safeArtworkUrl(pickValue('artwork', 'logo', 'logoUrl', 'image', 'cover'));
    const languageText = languages.join(' / ');
    const searchText = [
      title,
      regionText,
      cityLabel,
      ...categoryLabels,
      ...tags,
      ...languages,
      frequency,
    ].filter(Boolean).join(' ').toLocaleLowerCase();

    entries.push({
      id,
      title,
      item: base,
      artwork,
      countryCode,
      regionText,
      regionParts: uniqueText(displayRegionValues),
      regionKeys,
      cityKey,
      cityLabel,
      categoryKeys,
      categoryLabels,
      tags,
      frequency,
      languageText,
      languageLabels: languages,
      languageKeys: languages.map(normKey),
      codec: summary.codec,
      bitrate: summary.bitrate,
      lineCount: summary.lineCount,
      domestic,
      global,
      searchText,
    });
  }

  const catalogLanguages = mergeTextOptions(
    languages,
    entries.flatMap(entry => entry.languageLabels.map(label => ({ key: label, label }))),
  );
  return { entries, regions, languages: catalogLanguages, categories, cities, countryCodeByName };
}

function extractCurrentId(value) {
  const state = isObject(value) ? value : {};
  const current = state.current;
  if (typeof current === 'string') return current;
  if (isObject(current)) {
    return firstText(current.id, current.itemId, current.item?.id, current.audio?.id, state.currentId);
  }
  return firstText(state.currentId);
}

function normalizeSnapshot(value) {
  if (!isObject(value)) return null;
  const scope = typeof value.scope === 'string' && SCOPES.has(value.scope) ? value.scope : 'recommended';
  const limitText = (input, max = 300) => typeof input === 'string' ? input.slice(0, max) : '';
  const number = input => Number.isFinite(Number(input)) && Number(input) > 0 ? Number(input) : 0;
  return {
    scope,
    query: limitText(value.query),
    region: limitText(value.region, 160),
    language: limitText(value.language, 160),
    category: limitText(value.category, 160),
    city: limitText(value.city, 160),
    scrollY: number(value.scrollY),
    scrollTop: number(value.scrollTop),
    navScrollLeft: number(value.navScrollLeft),
  };
}

function setClassFlag(node, name, active) {
  if (!node) return;
  const current = String(node.className || '').split(/\s+/).filter(Boolean);
  const next = new Set(current);
  if (active) next.add(name);
  else next.delete(name);
  node.className = [...next].join(' ');
}

export function mountRadio(root, h, api, session, options = {}) {
  if (typeof h !== 'function') throw new TypeError('mountRadio requires an h helper');
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('mountRadio requires a root element');

  const refs = {};
  const initial = normalizeSnapshot(options.initial);
  const state = {
    scope: initial?.scope || 'recommended',
    query: initial?.query || '',
    region: initial?.region || '',
    language: initial?.language || '',
    category: initial?.category || '',
    city: initial?.city || '',
  };
  let catalog = { entries: [], regions: [], languages: [], categories: [], cities: [], countryCodeByName: new Map() };
  let remoteFacets = { countries: [], languages: [], categories: [] };
  let filterOptions = { regions: [], languages: [], categories: [], cities: [] };
  let loading = true;
  let loaded = false;
  let errorMessage = '';
  let destroyed = false;
  let autoRefreshMs = Number(options.autoRefreshMs);
  if (!Number.isFinite(autoRefreshMs) || autoRefreshMs < 0) autoRefreshMs = AUTO_REFRESH_MS;
  let autoRefreshTimer = 0;
  let autoRefreshSeq = 0;
  let autoRefreshController = null;
  let visibilityOff = null;
  const healthControllers = new Map();
  const healthResults = new Map();
  let requestSeq = 0;
  let activeController = null;
  let activeLoad = null;
  let facetsSeq = 0;
  let facetsController = null;
  let facetsLoad = null;
  let onlineSeq = 0;
  let onlineTimer = 0;
  let onlineTimeoutTimer = 0;
  let onlineController = null;
  let onlineRequest = null;
  const onlineTimeoutMs = Number.isFinite(Number(options.onlineSearchTimeoutMs)) && Number(options.onlineSearchTimeoutMs) > 0
    ? Number(options.onlineSearchTimeoutMs)
    : ONLINE_SEARCH_TIMEOUT_MS;
  const online = {
    active: false,
    loading: false,
    entries: [],
    errorMessage: '',
    timedOut: false,
    unsupportedCount: 0,
    stale: false,
    hasMore: false,
    source: '',
  };
  let pendingScroll = initial ? {
    scrollY: initial.scrollY,
    scrollTop: initial.scrollTop,
    navScrollLeft: initial.navScrollLeft,
  } : null;
  let currentId = '';
  let unsubscribeSession = null;
  let playbackNoticeTimer = 0;
  const library = options.library && typeof options.library === 'object' ? options.library : null;
  const canFavorite = Boolean(library && library.available !== false && typeof library.toggleFavorite === 'function');
  let favoriteEntries = [];
  let recentEntries = [];
  let favoriteIds = new Set();
  let favoriteSignature = '';
  let recentSignature = '';
  let libraryUnsubscribe = null;

  const listenerOffs = new Set();
  const resultOffs = [];
  const categoryOffs = [];
  const feedbackOffs = [];
  const onlineOffs = [];
  const onlineFeedbackOffs = [];
  const recentOffs = [];
  const localCardRecords = new Map();
  const onlineCardRecords = new Map();
  const recentCardRecords = new Map();
  const knownEntries = new Map();
  const navButtons = new Map();
  const categoryButtons = new Map();

  function bind(target, type, handler, local) {
    if (!target || typeof target.addEventListener !== 'function') return () => {};
    target.addEventListener(type, handler);
    const off = () => {
      try { target.removeEventListener(type, handler); } catch { /* ignore detached nodes */ }
      listenerOffs.delete(off);
    };
    listenerOffs.add(off);
    if (local) local.push(off);
    return off;
  }

  function releaseScoped(list) {
    for (const off of list.splice(0)) {
      try { off(); } catch { /* keep cleanup moving */ }
    }
  }

  function applyPendingScroll() {
    if (!pendingScroll) return;
    const scroll = pendingScroll;
    pendingScroll = null;
    try {
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: scroll.scrollY, left: 0, behavior: 'auto' });
      }
    } catch { /* scroll restoration is best effort */ }
    try {
      if (Number.isFinite(scroll.scrollTop)) root.scrollTop = scroll.scrollTop;
      if (Number.isFinite(scroll.navScrollLeft) && refs.nav) refs.nav.scrollLeft = scroll.navScrollLeft;
    } catch { /* ignore read-only scroll containers */ }
  }

  function readScroll() {
    let scrollY = 0;
    try {
      if (typeof window !== 'undefined' && Number.isFinite(Number(window.scrollY))) {
        scrollY = Math.max(0, Number(window.scrollY));
      }
    } catch { /* ignore unavailable window scroll */ }
    const scrollTop = Number.isFinite(Number(root.scrollTop)) ? Math.max(0, Number(root.scrollTop)) : 0;
    const navScrollLeft = refs.nav && Number.isFinite(Number(refs.nav.scrollLeft))
      ? Math.max(0, Number(refs.nav.scrollLeft))
      : 0;
    return { scrollY, scrollTop, navScrollLeft };
  }

  function capture() {
    const scroll = readScroll();
    return {
      v: 1,
      scope: state.scope,
      query: state.query.slice(0, 300),
      region: state.region,
      language: state.language,
      category: state.category,
      city: state.city,
      ...scroll,
    };
  }

  function updateNav() {
    for (const [scope, button] of navButtons) {
      const active = scope === state.scope;
      setClassFlag(button, 'is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function updateSearchClear() {
    if (refs.searchClear) refs.searchClear.hidden = !state.query;
    if (refs.clearFilters) refs.clearFilters.hidden = !(state.query || state.region || state.language || state.category || state.city || state.scope !== 'recommended');
  }

  function resolveRegionSelection(value) {
    const raw = text(value);
    if (!raw) return '';
    const option = findCountryOption(filterOptions.regions, raw);
    if (option) return option.key;
    const mappedCode = catalog.countryCodeByName.get(normKey(raw));
    if (mappedCode) {
      const mapped = filterOptions.regions.find(item => item.code === mappedCode);
      return mapped?.key || mappedCode;
    }
    return raw;
  }

  function countryCodeForSearch() {
    const key = resolveRegionSelection(state.region);
    if (!key) return '';
    const option = findCountryOption(filterOptions.regions, key);
    if (option?.code) return option.code;
    const mapped = catalog.countryCodeByName.get(normKey(key));
    if (mapped) return mapped;
    return /^[a-z]{2,8}$/i.test(key) ? key.toUpperCase() : key;
  }

  function onlineCriteria() {
    const query = text(state.query);
    const countryCode = countryCodeForSearch();
    const language = text(state.language);
    const genre = text(state.category);
    return {
      active: query.length >= 2 || Boolean(text(state.region) || language || genre),
      query,
      countryCode,
      language,
      genre,
    };
  }

  function syncFilterControls() {
    if (refs.regionSelect) {
      const selected = resolveRegionSelection(state.region);
      refs.regionSelect.value = filterOptions.regions.some(option => option.key === selected) ? selected : '';
    }
    if (refs.languageSelect) {
      refs.languageSelect.value = filterOptions.languages.some(option => option.key === state.language) ? state.language : '';
    }
    if (refs.categorySelect) {
      refs.categorySelect.value = filterOptions.categories.some(option => option.key === state.category) ? state.category : '';
    }
    if (refs.citySelect) {
      refs.citySelect.value = catalog.cities.some(option => option.key === state.city) ? state.city : '';
    }
  }

  function updateCurrentVisual() {
    for (const records of [localCardRecords, onlineCardRecords]) {
      for (const [id, record] of records) {
        const active = Boolean(currentId) && id === currentId;
        setClassFlag(record.card, 'is-current', active);
        if (active) record.card.setAttribute('aria-current', 'true');
        else record.card.removeAttribute('aria-current');
        if (record.badge) record.badge.hidden = !active;
      }
    }
  }

  function updateCurrentFromSession(hint) {
    if (destroyed) return;
    let sessionState = hint;
    if (!(isObject(hint) && Object.prototype.hasOwnProperty.call(hint, 'current'))) {
      try { sessionState = session?.getState?.(); } catch { sessionState = hint; }
    }
    currentId = extractCurrentId(sessionState);
    updateCurrentVisual();
  }

  function clearPlaybackNotice() {
    if (playbackNoticeTimer) {
      clearTimeout(playbackNoticeTimer);
      playbackNoticeTimer = 0;
    }
    if (refs.playbackNotice) {
      refs.playbackNotice.hidden = true;
      refs.playbackNotice.textContent = '';
    }
  }

  function showPlaybackNotice(error) {
    const message = sanitizePublicMessage(error?.message, '暂时无法播放这个电台，请稍后重试。');
    if (refs.playbackNotice) {
      refs.playbackNotice.textContent = message;
      refs.playbackNotice.hidden = false;
    }
    if (playbackNoticeTimer) clearTimeout(playbackNoticeTimer);
    playbackNoticeTimer = setTimeout(clearPlaybackNotice, 5000);
  }

  function entryFromSavedItem(raw) {
    const item = isObject(raw?.item) ? raw.item : raw;
    if (!isObject(item)) return null;
    const known = knownEntries.get(item.id) ||
      catalog.entries.find(entry => entry.id === item.id);
    if (known) return known;
    try {
      return normalizeCatalog({ stations: [item] }).entries[0] || null;
    } catch {
      return null;
    }
  }

  function readLibraryState() {
    if (!library) {
      favoriteEntries = [];
      recentEntries = [];
      favoriteIds = new Set();
      favoriteSignature = '';
      recentSignature = '';
      return false;
    }
    let favorites = [];
    let recents = [];
    try { favorites = library.getFavorites?.() || []; } catch { favorites = []; }
    try { recents = library.getRecent?.() || []; } catch { recents = []; }
    favoriteEntries = (Array.isArray(favorites) ? favorites : [])
      .map(entryFromSavedItem).filter(Boolean);
    recentEntries = (Array.isArray(recents) ? recents : [])
      .map(entryFromSavedItem).filter(Boolean);
    favoriteIds = new Set(favoriteEntries.map(entry => entry.id));
    const nextFavoriteSignature = favoriteEntries.map(entry => entry.id).join('|');
    const nextRecentSignature = recentEntries.map(entry => entry.id).join('|');
    const changed = nextFavoriteSignature !== favoriteSignature || nextRecentSignature !== recentSignature;
    favoriteSignature = nextFavoriteSignature;
    recentSignature = nextRecentSignature;
    return changed;
  }

  function updateFavoriteButtons() {
    for (const records of [localCardRecords, onlineCardRecords, recentCardRecords]) {
      for (const [id, record] of records) {
        const button = record.favoriteButton;
        if (!button) continue;
        const active = favoriteIds.has(id);
        button.textContent = active ? '★' : '☆';
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        button.setAttribute('aria-label', (active ? '取消收藏 ' : '收藏 ') + (record.card?.textContent || '电台'));
      }
    }
  }

  function toggleFavorite(entry) {
    if (!canFavorite || destroyed || !entry) return;
    try {
      const result = library.toggleFavorite(entry.item);
      if (result && typeof result.catch === 'function') {
        result.catch(() => { if (!destroyed) refs.status && (refs.status.textContent = '收藏保存失败，请稍后重试。'); });
      }
      readLibraryState();
      if (state.scope === 'favorites' || state.scope === 'recent') renderResults();
      else {
        updateFavoriteButtons();
        renderRecentSection();
      }
    } catch {
      if (refs.status) refs.status.textContent = '收藏保存失败，请稍后重试。';
    }
  }

  function playEntry(entry, queueEntries) {
    if (destroyed || !entry) return;
    clearPlaybackNotice();
    knownEntries.set(entry.id, entry);
    const queue = Array.isArray(queueEntries) && queueEntries.length ? queueEntries : [entry];
    const items = queue.map(item => item?.item || item).filter(item => isObject(item));
    const target = Math.max(0, items.findIndex(item => item.id === entry.id));
    try {
      const result = session && typeof session.setQueue === 'function'
        ? session.setQueue(items, target, { autoplay: true })
        : session?.playItem?.(entry.item, { autoplay: true });
      if (result && typeof result.catch === 'function') {
        result.catch(err => {
          if (!destroyed) showPlaybackNotice(err);
        });
      }
    } catch (err) {
      showPlaybackNotice(err);
    }
  }

  function rebuildSelect(select, allLabel, items) {
    if (!select) return;
    select.replaceChildren(
      h('option', { value: '' }, allLabel),
      ...items.map(item => h('option', { value: item.key }, item.label)),
    );
  }

  function rebuildFilterOptions() {
    filterOptions = {
      regions: mergeCountryOptions(remoteFacets.countries, catalog.regions),
      languages: mergeTextOptions(remoteFacets.languages, catalog.languages),
      categories: mergeTextOptions(remoteFacets.categories, catalog.categories),
      cities: catalog.cities,
    };
    rebuildSelect(refs.regionSelect, '全部地区', filterOptions.regions);
    rebuildSelect(refs.languageSelect, '全部语言', filterOptions.languages);
    rebuildSelect(refs.categorySelect, '全部分类', filterOptions.categories);
    rebuildSelect(refs.citySelect, '全部城市', catalog.cities);
    if (loaded) {
      const region = resolveRegionSelection(state.region);
      if (region && filterOptions.regions.some(option => option.key === region)) state.region = region;
      else if (state.region && filterOptions.regions.length && !findCountryOption(filterOptions.regions, state.region)) state.region = '';
      if (state.language) {
        const matchedLanguage = filterOptions.languages.find(option => normKey(option.key) === normKey(state.language) || normKey(option.label) === normKey(state.language));
        if (matchedLanguage) state.language = matchedLanguage.key;
        else if (filterOptions.languages.length) state.language = '';
      }
      if (state.category) {
        const matchedCategory = filterOptions.categories.find(option => normKey(option.key) === normKey(state.category) || normKey(option.label) === normKey(state.category));
        if (matchedCategory) state.category = matchedCategory.key;
        else if (filterOptions.categories.length) state.category = '';
      }
      if (!catalog.cities.some(option => option.key === state.city)) state.city = '';
    }
    if (refs.cityFilter) refs.cityFilter.hidden = !catalog.cities.length && state.scope !== 'city';
    syncFilterControls();
  }

  function syncCategoryButtons() {
    for (const [key, record] of categoryButtons) {
      const active = key === state.category;
      setClassFlag(record.card, 'is-active', active);
      record.card.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function renderCategories() {
    releaseScoped(categoryOffs);
    categoryButtons.clear();
    refs.categoryGrid.replaceChildren();
    refs.categoriesSection.hidden = !catalog.categories.length;
    if (!catalog.categories.length) return;
    for (const category of catalog.categories) {
      const count = catalog.entries.filter(entry => entry.categoryKeys.includes(category.key)).length;
      const card = h('button', {
        type: 'button',
        class: 'radio-category-card',
        'data-radio-category': category.key,
        'aria-pressed': state.category === category.key ? 'true' : 'false',
      },
        h('span', { class: 'radio-category-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'radio-category-copy' },
          h('strong', {}, category.label),
          count > 0 ? h('small', {}, `${count} 个电台`) : null,
        ),
      );
      bind(card, 'click', () => {
        state.category = state.category === category.key ? '' : category.key;
        if (state.scope === 'favorites' || state.scope === 'recent') state.scope = 'recommended';
        syncCategoryButtons();
        syncFilterControls();
        renderResults();
        scheduleOnlineSearch();
      }, categoryOffs);
      categoryButtons.set(category.key, { card });
      refs.categoryGrid.append(card);
    }
    syncCategoryButtons();
  }

  function matchesFilters(entry) {
    const query = normKey(state.query);
    const region = resolveRegionSelection(state.region);
    const language = normKey(state.language);
    if (region && !entry.regionKeys.includes(region)) return false;
    if (language && !(entry.languageKeys || []).some(value => value === language || value.includes(language))) return false;
    if (state.category && !entry.categoryKeys.includes(state.category)) return false;
    if (state.city && entry.cityKey !== state.city) return false;
    if (query && !entry.searchText.includes(query)) return false;
    return true;
  }

  function filteredEntries() {
    if (state.scope === 'favorites') return favoriteEntries.filter(matchesFilters);
    if (state.scope === 'recent') return recentEntries.filter(matchesFilters);
    return catalog.entries.filter(entry => {
      if (state.scope === 'domestic' && !entry.domestic) return false;
      if (state.scope === 'global' && !entry.global) return false;
      if (state.scope === 'city' && !entry.cityKey) return false;
      if (state.scope === 'category' && !entry.categoryKeys.length) return false;
      return matchesFilters(entry);
    });
  }

  function emptyCopy(total) {
    if (state.scope === 'favorites') {
      return ['暂无收藏', canFavorite
        ? '点击电台卡片上的星标即可收藏，收藏会随账号同步。'
        : '当前未连接账号同步，无法保存或同步收藏。'];
    }
    if (state.scope === 'recent') {
      return ['还没有最近收听', canFavorite
        ? '实际播放过的电台会记录在这里，并随账号同步。'
        : '当前未连接账号同步，无法记录最近收听。'];
    }
    if (!loaded) return ['目录中还没有电台', '请稍后刷新，或等待电台来源完成配置。'];
    if (!total) return ['目录中还没有电台', '请稍后刷新，或等待电台来源完成配置。'];
    return ['没有找到匹配的电台', '试试更换关键词，或清除地区、语言、分类筛选。'];
  }

  function entryStreams(entry) {
    const item = isObject(entry?.item) ? entry.item : {};
    const raw = Array.isArray(item.streams) ? item.streams : Array.isArray(item.lines) ? item.lines : [];
    return raw.filter(stream => isObject(stream)
      && text(stream.id)
      && stream.enabled !== false
      && stream.disabled !== true);
  }

  function healthStreamId(entry) {
    const streams = entryStreams(entry);
    if (!streams.length) return '';
    let sessionStream = '';
    try {
      const snapshot = session?.getState?.();
      if (snapshot && extractCurrentId(snapshot) === entry.id) sessionStream = text(snapshot.streamId);
    } catch { /* ignore session read failures */ }
    return streams.some(stream => stream.id === sessionStream) ? sessionStream : streams[0].id;
  }

  function healthResultKey(entry) {
    const streamId = healthStreamId(entry);
    return streamId ? `${entry.id}|${streamId}` : '';
  }

  function setHealthDisplay(record, state, message) {
    if (!record || !record.healthStatus) return;
    const value = text(message);
    record.healthStatus.hidden = !value;
    record.healthStatus.textContent = value;
    record.healthStatus.setAttribute('data-health-status', state || '');
    if (record.healthButton) {
      record.healthButton.disabled = state === 'checking';
      record.healthButton.setAttribute('aria-busy', state === 'checking' ? 'true' : 'false');
    }
  }

  function formatHealthMessage(health) {
    if (!isObject(health)) return '线路检查失败，请稍后重试';
    if (health.status === 'ok') {
      const parts = ['线路可用'];
      const latency = Number(health.latencyMs);
      if (Number.isFinite(latency) && latency >= 0) parts.push(`${Math.round(latency)} ms`);
      if (health.cached === true) parts.push('近期结果');
      return parts.join(' · ');
    }
    const cachedNote = health.cached === true ? '（近期结果）' : '';
    if (health.errorCode === 'timeout') return `线路检查超时${cachedNote}`;
    const httpStatus = Number(health.httpStatus);
    if (Number.isInteger(httpStatus) && httpStatus >= 100) {
      return `线路暂不可用（HTTP ${httpStatus}）${cachedNote}`;
    }
    if (health.errorCode === 'empty_body') return `线路没有返回音频${cachedNote}`;
    return `线路暂不可用${cachedNote}`;
  }

  function checkStationHealth(entry, record) {
    if (destroyed || !entry || !record || healthControllers.has(entry.id)) return;
    const streamId = healthStreamId(entry);
    if (!streamId) return;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    healthControllers.set(entry.id, controller);
    const key = `${entry.id}|${streamId}`;
    setHealthDisplay(record, 'checking', '正在检查线路…');
    let timedOut = false;
    const timeoutTimer = controller
      ? setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore abort failures */ }
      }, HEALTH_CHECK_CLIENT_TIMEOUT_MS)
      : 0;
    let request;
    try {
      request = api('/api/radio/health', {
        method: 'POST',
        body: { stationId: entry.id, streamId },
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      request = Promise.reject(err);
    }
    Promise.resolve(request).then(payload => {
      if (destroyed || healthControllers.get(entry.id) !== controller) return;
      const health = isObject(payload?.health) ? payload.health : payload;
      const state = health?.status === 'ok' ? 'ok' : 'failed';
      const message = formatHealthMessage(health);
      healthResults.set(key, { state, message });
      setHealthDisplay(record, state, message);
    }).catch(err => {
      if (destroyed || healthControllers.get(entry.id) !== controller) return;
      if (timedOut) {
        const message = '线路检查超时，请稍后重试';
        healthResults.set(key, { state: 'failed', message });
        setHealthDisplay(record, 'failed', message);
        return;
      }
      if (controller?.signal?.aborted || err?.name === 'AbortError') return;
      const message = '线路检查失败，请稍后重试';
      healthResults.set(key, { state: 'failed', message });
      setHealthDisplay(record, 'failed', message);
    }).finally(() => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (healthControllers.get(entry.id) === controller) healthControllers.delete(entry.id);
    });
  }

  function createStationCard(entry, origin, offs, recordMap, queueEntries = [entry]) {
    knownEntries.set(entry.id, entry);
    const artworkFallback = h('span', { class: 'radio-artwork-fallback', 'aria-hidden': 'true' }, Array.from(entry.title)[0] || '电');
    const artwork = h('span', { class: 'radio-artwork' }, artworkFallback);
    if (entry.artwork) {
      const image = h('img', {
        src: entry.artwork,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        draggable: 'false',
      });
      artworkFallback.hidden = true;
      bind(image, 'error', () => {
        image.hidden = true;
        artworkFallback.hidden = false;
      }, offs);
      artwork.append(image);
    }

    const badge = h('span', { class: 'radio-current-badge', hidden: true }, '正在播放');
    const tags = entry.tags.length
      ? h('span', { class: 'radio-tags' }, ...entry.tags.map(tag => h('span', { class: 'radio-tag' }, tag)))
      : null;
    const metaValues = [
      entry.frequency,
      entry.languageText,
      entry.codec,
      entry.bitrate,
      entry.lineCount ? `${entry.lineCount} 条线路` : '',
    ].filter(Boolean);
    const meta = metaValues.length
      ? h('span', { class: 'radio-meta' }, ...metaValues.map(value => h('span', { class: 'radio-meta-item' }, value)))
      : null;
    const regionLine = uniqueText([...(entry.regionParts || []), entry.cityLabel]).join(' · ');
    const card = h('button', {
      type: 'button',
      class: 'radio-station-card',
      'data-radio-id': entry.id,
      'data-radio-origin': origin,
    },
      artwork,
      h('span', { class: 'radio-card-body' },
        h('span', { class: 'radio-card-head' },
          h('strong', { class: 'radio-station-title' }, entry.title),
          badge,
        ),
        regionLine ? h('span', { class: 'radio-region' }, regionLine) : null,
        tags,
        meta,
      ),
    );
    bind(card, 'click', () => playEntry(entry, queueEntries), offs);
    let favoriteButton = null;
    if (canFavorite) {
      const active = favoriteIds.has(entry.id);
      favoriteButton = h('button', {
        type: 'button',
        class: 'radio-favorite-btn',
        'data-radio-action': 'favorite',
        'data-radio-id': entry.id,
        'aria-label': (active ? '取消收藏 ' : '收藏 ') + entry.title,
        'aria-pressed': active ? 'true' : 'false',
        title: active ? '取消收藏' : '收藏',
      }, active ? '★' : '☆');
      bind(favoriteButton, 'click', event => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        toggleFavorite(entry);
      }, offs);
    }
    let healthButton = null;
    if (entryStreams(entry).length) {
      healthButton = h('button', {
        type: 'button',
        class: 'radio-health-btn',
        'data-radio-action': 'health',
        'data-radio-id': entry.id,
        'aria-label': '检查线路：' + entry.title,
        title: '检查线路',
      }, '测');
      bind(healthButton, 'click', event => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        checkStationHealth(entry, recordMap.get(entry.id));
      }, offs);
    }
    const healthStatus = healthButton
      ? h('span', {
        class: 'radio-health-status',
        'data-radio-health-status': '',
        role: 'status',
        'aria-live': 'polite',
        hidden: true,
      })
      : null;
    const actions = [favoriteButton, healthButton].filter(Boolean);
    const shell = actions.length
      ? h('div', { class: 'radio-station-shell' }, card, ...actions, ...(healthStatus ? [healthStatus] : []))
      : card;
    const record = { card, badge, favoriteButton, healthButton, healthStatus, shell };
    recordMap.set(entry.id, record);
    if (healthButton) {
      const saved = healthResults.get(healthResultKey(entry));
      if (saved) setHealthDisplay(record, saved.state, saved.message);
    }
    return shell;
  }

  function renderRecentSection() {
    if (!refs.recentGrid || !refs.recentEmpty) return;
    releaseScoped(recentOffs);
    recentCardRecords.clear();
    refs.recentGrid.replaceChildren();
    const entries = recentEntries.slice(0, 6);
    if (refs.recentEmptyText) {
      refs.recentEmptyText.textContent = canFavorite
        ? '实际播放过的电台会记录在这里，并随账号同步。'
        : '当前未连接账号同步，无法记录最近收听。';
    }
    refs.recentEmpty.hidden = entries.length > 0;
    refs.recentGrid.hidden = entries.length === 0;
    if (!entries.length) return;
    for (const entry of entries) {
      refs.recentGrid.append(createStationCard(entry, 'recent', recentOffs, recentCardRecords, recentEntries));
    }
    updateCurrentVisual();
  }

  function renderResults() {
    releaseScoped(resultOffs);
    localCardRecords.clear();
    refs.grid.replaceChildren();
    releaseScoped(feedbackOffs);
    refs.feedback.replaceChildren();
    refs.grid.hidden = true;
    refs.stationsSection.setAttribute('aria-busy', loading ? 'true' : 'false');
    updateNav();
    updateSearchClear();
    syncFilterControls();
    syncCategoryButtons();

    if (loading) {
      refs.resultSummary.textContent = '正在加载目录';
      refs.status.textContent = '正在加载电台目录…';
      refs.feedback.append(h('div', { class: 'radio-state radio-state-loading', role: 'status' },
        h('span', { class: 'radio-spinner', 'aria-hidden': 'true' }),
        h('strong', {}, '正在加载电台目录…'),
        h('span', {}, '正在读取公开电台元数据。'),
      ));
      return;
    }

    if (errorMessage) {
      refs.resultSummary.textContent = '加载失败';
      refs.status.textContent = '电台目录加载失败';
      const retry = h('button', { type: 'button', class: 'radio-button radio-button-primary', 'data-radio-action': 'retry' }, '重试');
      bind(retry, 'click', () => { void refresh(); }, feedbackOffs);
      refs.feedback.append(h('div', { class: 'radio-state radio-state-error', role: 'alert' },
        h('strong', {}, '无法加载电台目录'),
        h('span', {}, errorMessage),
        retry,
      ));
      return;
    }

    renderRecentSection();
    const rows = filteredEntries();
    const total = state.scope === 'favorites'
      ? favoriteEntries.length
      : state.scope === 'recent' ? recentEntries.length : catalog.entries.length;
    refs.resultSummary.textContent = rows.length === total
      ? `${total} 个电台`
      : `${rows.length} / ${total} 个电台`;
    refs.status.textContent = rows.length ? `显示 ${rows.length} 个电台` : '没有符合条件的电台';

    if (!rows.length) {
      const [title, detail] = emptyCopy(total);
      const actions = [];
      if (state.scope === 'favorites' || state.scope === 'recent') {
        const back = h('button', { type: 'button', class: 'radio-button', 'data-radio-action': 'back-recommended' }, '返回全部电台');
        bind(back, 'click', () => {
          state.scope = 'recommended';
          state.query = '';
          state.region = '';
          state.language = '';
          state.category = '';
          state.city = '';
          refs.search.value = '';
          renderResults();
          scheduleOnlineSearch();
        }, feedbackOffs);
        actions.push(back);
      } else if (state.query || state.region || state.language || state.category || state.city || state.scope !== 'recommended') {
        const clear = h('button', { type: 'button', class: 'radio-button', 'data-radio-action': 'clear-filters' }, '清除筛选');
        bind(clear, 'click', () => {
          state.scope = 'recommended';
          state.query = '';
          state.region = '';
          state.language = '';
          state.category = '';
          state.city = '';
          refs.search.value = '';
          renderResults();
          scheduleOnlineSearch();
          refs.search.focus?.();
        }, feedbackOffs);
        actions.push(clear);
      }
      refs.feedback.append(h('div', { class: 'radio-state radio-state-empty', role: 'status' },
        h('span', { class: 'radio-empty-mark', 'aria-hidden': 'true' }, '♪'),
        h('strong', {}, title),
        h('span', {}, detail),
        ...actions,
      ));
      return;
    }

    refs.grid.hidden = false;
    for (const entry of rows) {
      refs.grid.append(createStationCard(entry, 'local', resultOffs, localCardRecords, rows));
    }
    updateCurrentVisual();
  }

  function renderOnline() {
    if (!refs.onlineSection) return;
    releaseScoped(onlineOffs);
    releaseScoped(onlineFeedbackOffs);
    onlineCardRecords.clear();
    refs.onlineGrid.replaceChildren();
    refs.onlineNotices.replaceChildren();
    refs.onlineFeedback.replaceChildren();
    refs.onlineGrid.hidden = true;
    refs.onlineSection.hidden = !online.active;
    refs.onlineSection.setAttribute('aria-busy', online.loading ? 'true' : 'false');
    if (!online.active) {
      refs.onlineSummary.textContent = '';
      refs.onlineStatus.textContent = '';
      return;
    }

    const notices = [];
    if (online.stale) {
      notices.push(h('p', {
        class: 'radio-online-notice radio-online-notice-stale',
        'data-radio-online-notice': 'stale',
        role: 'status',
      }, '在线目录当前为缓存结果，内容可能不是最新。'));
    }
    if (online.unsupportedCount > 0) {
      notices.push(h('p', {
        class: 'radio-online-notice radio-online-notice-unsupported',
        'data-radio-online-notice': 'unsupported',
        role: 'status',
      }, `另有 ${online.unsupportedCount} 个在线电台因格式暂不支持，未显示。`));
    }
    if (online.hasMore && online.entries.length) {
      notices.push(h('p', {
        class: 'radio-online-notice',
        'data-radio-online-notice': 'more',
      }, `当前仅显示前 ${ONLINE_SEARCH_LIMIT} 个在线结果。`));
    }
    if (notices.length) refs.onlineNotices.append(...notices);

    if (online.loading) {
      refs.onlineSummary.textContent = '在线搜索中';
      refs.onlineStatus.textContent = '正在搜索在线目录…';
      refs.onlineFeedback.append(h('div', { class: 'radio-state radio-state-loading', role: 'status' },
        h('span', { class: 'radio-spinner', 'aria-hidden': 'true' }),
        h('strong', {}, '正在搜索在线目录…'),
        h('span', {}, '正在加载在线搜索结果。'),
      ));
      return;
    }

    if (online.errorMessage) {
      refs.onlineSummary.textContent = '在线搜索失败';
      refs.onlineStatus.textContent = online.timedOut ? '在线目录搜索超时' : '在线目录搜索失败';
      const retry = h('button', {
        type: 'button',
        class: 'radio-button',
        'data-radio-action': 'retry-online',
      }, '重试在线搜索');
      bind(retry, 'click', () => scheduleOnlineSearch(true), onlineFeedbackOffs);
      refs.onlineFeedback.append(h('div', { class: 'radio-state radio-state-error', role: 'alert' },
        h('strong', {}, online.timedOut ? '在线搜索超时' : '无法搜索在线目录'),
        h('span', {}, online.errorMessage),
        retry,
      ));
      return;
    }

    const count = online.entries.length;
    refs.onlineSummary.textContent = `${count} 个在线电台`;
    refs.onlineStatus.textContent = count ? `显示 ${count} 个在线电台` : '在线目录没有匹配结果';
    if (!count) {
      refs.onlineFeedback.append(h('div', { class: 'radio-state radio-state-empty', role: 'status' },
        h('span', { class: 'radio-empty-mark', 'aria-hidden': 'true' }, '⌁'),
        h('strong', {}, '在线目录没有找到匹配的电台'),
        h('span', {}, '试试更换关键词，或调整地区、语言和分类筛选。'),
      ));
      return;
    }

    refs.onlineGrid.hidden = false;
    for (const entry of online.entries) {
      refs.onlineGrid.append(createStationCard(entry, 'online', onlineOffs, onlineCardRecords, online.entries));
    }
    updateCurrentVisual();
  }

  function resetOnlineState() {
    online.active = false;
    online.loading = false;
    online.entries = [];
    online.errorMessage = '';
    online.timedOut = false;
    online.unsupportedCount = 0;
    online.stale = false;
    online.hasMore = false;
    online.source = '';
  }

  function cancelOnlineWork() {
    onlineSeq += 1;
    if (onlineTimer) {
      clearTimeout(onlineTimer);
      onlineTimer = 0;
    }
    if (onlineTimeoutTimer) {
      clearTimeout(onlineTimeoutTimer);
      onlineTimeoutTimer = 0;
    }
    if (onlineController) {
      try { onlineController.abort(); } catch { /* ignore aborts */ }
      onlineController = null;
    }
    onlineRequest = null;
  }

  function onlineSearchUrl(criteria) {
    const params = new URLSearchParams();
    params.set('q', criteria.query);
    params.set('countryCode', criteria.countryCode);
    params.set('language', criteria.language);
    params.set('genre', criteria.genre);
    params.set('page', '1');
    params.set('limit', String(ONLINE_SEARCH_LIMIT));
    return `/api/radio/search?${params.toString()}`;
  }

  async function runOnlineSearch(seq) {
    if (destroyed || seq !== onlineSeq) return;
    const criteria = onlineCriteria();
    if (!criteria.active) {
      resetOnlineState();
      renderOnline();
      return;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    onlineController = controller;
    let timedOut = false;
    const url = onlineSearchUrl(criteria);
    const request = (async () => {
      try {
        if (typeof api !== 'function') throw new Error('当前环境无法请求在线目录。');
        const fetchRequest = api(url, controller ? { signal: controller.signal } : {});
        const timeoutRequest = new Promise((_, reject) => {
          onlineTimeoutTimer = setTimeout(() => {
            onlineTimeoutTimer = 0;
            timedOut = true;
            try { controller?.abort(); } catch { /* ignore aborts */ }
            const timeoutError = new Error('在线目录搜索超时，请稍后重试。');
            timeoutError.name = 'TimeoutError';
            reject(timeoutError);
          }, onlineTimeoutMs);
        });
        const payload = await Promise.race([Promise.resolve(fetchRequest), timeoutRequest]);
        if (destroyed || seq !== onlineSeq || onlineController !== controller) return;
        const roots = [payload, payload?.data, payload?.result].filter(isObject);
        const pickField = key => {
          for (const root of roots) {
            if (Object.prototype.hasOwnProperty.call(root, key)) return root[key];
          }
          return undefined;
        };
        const count = Number(pickField('unsupportedCount'));
        online.entries = normalizeCatalog(payload).entries;
        online.loading = false;
        online.errorMessage = '';
        online.timedOut = false;
        online.unsupportedCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
        online.stale = pickField('stale') === true;
        online.hasMore = pickField('hasMore') === true;
        online.source = firstText(pickField('source'));
        renderOnline();
      } catch (err) {
        if (destroyed || seq !== onlineSeq || onlineController !== controller) return;
        const timeout = timedOut || err?.name === 'TimeoutError' || /timeout|超时/i.test(firstText(err?.message));
        if (!timeout && (controller?.signal?.aborted || err?.name === 'AbortError')) return;
        online.loading = false;
        online.entries = [];
        online.timedOut = timeout;
        online.errorMessage = timeout
          ? '在线目录搜索超时，请稍后重试。'
          : sanitizePublicMessage(err?.message, '暂时无法搜索在线目录，请稍后重试。');
        online.unsupportedCount = 0;
        online.stale = false;
        online.hasMore = false;
        online.source = '';
        renderOnline();
      } finally {
        if (seq === onlineSeq && onlineController === controller) {
          if (onlineTimeoutTimer) {
            clearTimeout(onlineTimeoutTimer);
            onlineTimeoutTimer = 0;
          }
          onlineController = null;
        }
        if (onlineRequest === request) onlineRequest = null;
      }
    })();
    onlineRequest = request;
    await request;
  }

  function scheduleOnlineSearch(immediate = false) {
    if (destroyed) return;
    cancelOnlineWork();
    const criteria = onlineCriteria();
    if (!criteria.active) {
      resetOnlineState();
      renderOnline();
      return;
    }
    online.active = true;
    online.loading = true;
    online.entries = [];
    online.errorMessage = '';
    online.timedOut = false;
    online.unsupportedCount = 0;
    online.stale = false;
    online.hasMore = false;
    online.source = '';
    const seq = onlineSeq;
    renderOnline();
    if (immediate) {
      void runOnlineSearch(seq);
      return;
    }
    onlineTimer = setTimeout(() => {
      onlineTimer = 0;
      if (!destroyed && seq === onlineSeq) void runOnlineSearch(seq);
    }, ONLINE_SEARCH_DEBOUNCE_MS);
  }

  async function loadCatalog() {
    if (destroyed) return;
    const seq = ++requestSeq;
    if (activeController) {
      try { activeController.abort(); } catch { /* ignore aborts */ }
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeController = controller;
    loading = true;
    errorMessage = '';
    renderResults();
    const request = (async () => {
      try {
        if (typeof api !== 'function') throw new Error('当前环境无法请求电台目录。');
        const payload = await api('/api/radio/catalog', controller ? { signal: controller.signal } : {});
        if (destroyed || seq !== requestSeq) return;
        catalog = normalizeCatalog(payload);
        rememberCatalogEntries(catalog.entries);
        loading = false;
        loaded = true;
        errorMessage = '';
        readLibraryState();
        rebuildFilterOptions();
        renderCategories();
        renderResults();
        applyPendingScroll();
      } catch (err) {
        if (destroyed || seq !== requestSeq) return;
        if (controller?.signal?.aborted || err?.name === 'AbortError') return;
        loading = false;
        loaded = false;
        errorMessage = sanitizePublicMessage(err?.message, '暂时无法读取电台目录，请稍后重试。');
        renderResults();
      } finally {
        if (activeController === controller) activeController = null;
      }
    })();
    activeLoad = request;
    await request;
  }

  async function loadFacets() {
    if (destroyed) return;
    const seq = ++facetsSeq;
    if (facetsController) {
      try { facetsController.abort(); } catch { /* ignore aborts */ }
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    facetsController = controller;
    const request = (async () => {
      try {
        if (typeof api !== 'function') return;
        const payload = await api('/api/radio/facets', controller ? { signal: controller.signal } : {});
        if (destroyed || seq !== facetsSeq) return;
        remoteFacets = normalizeFacetsPayload(payload);
        rebuildFilterOptions();
        renderResults();
      } catch (err) {
        if (destroyed || seq !== facetsSeq) return;
        if (controller?.signal?.aborted || err?.name === 'AbortError') return;
        // Facets are optional: keep catalog-derived filters and the local directory.
      } finally {
        if (facetsController === controller) facetsController = null;
      }
    })();
    facetsLoad = request;
    await request;
  }

  async function refresh() {
    if (destroyed) return;
    await Promise.all([loadCatalog(), loadFacets()]);
  }

  function pageHidden() {
    try {
      return typeof document !== 'undefined' && document.hidden === true;
    } catch {
      return false;
    }
  }

  function clearAutoRefreshTimer() {
    if (!autoRefreshTimer) return;
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = 0;
  }

  function scheduleAutoRefresh() {
    if (destroyed || !autoRefreshMs) return;
    clearAutoRefreshTimer();
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = 0;
      if (destroyed) return;
      if (pageHidden()) {
        scheduleAutoRefresh();
        return;
      }
      void silentCatalogRefresh().finally(() => {
        if (!destroyed) scheduleAutoRefresh();
      });
    }, autoRefreshMs);
  }

  /**
   * Periodic directory refresh. It never flips the page into the loading
   * state: a failed refresh keeps the previous catalog and the playing
   * session untouched, while a successful one swaps metadata in place.
   */
  async function silentCatalogRefresh() {
    if (destroyed || autoRefreshController || loading) return;
    if (typeof api !== 'function') return;
    const seq = ++autoRefreshSeq;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    autoRefreshController = controller;
    try {
      const payload = await api('/api/radio/catalog', controller ? { signal: controller.signal } : {});
      if (destroyed || seq !== autoRefreshSeq) return;
      const next = normalizeCatalog(payload);
      // Never replace a loaded catalog with an unexpected empty payload.
      if (!next.entries.length && catalog.entries.length) return;
      catalog = next;
      rememberCatalogEntries(next.entries);
      loading = false;
      loaded = true;
      errorMessage = '';
      readLibraryState();
      rebuildFilterOptions();
      renderCategories();
      renderResults();
      applyPendingScroll();
    } catch (err) {
      if (destroyed || seq !== autoRefreshSeq) return;
      if (controller?.signal?.aborted || err?.name === 'AbortError') return;
      // Silent refresh failures keep the existing catalog and playback.
    } finally {
      if (autoRefreshController === controller) autoRefreshController = null;
    }
  }

  function rememberCatalogEntries(entries) {
    for (const entry of entries) knownEntries.set(entry.id, entry);
  }

  async function restore(snapshot) {
    if (destroyed) return;
    const next = normalizeSnapshot(snapshot);
    if (!next) return;
    state.scope = next.scope;
    state.query = next.query;
    state.region = next.region;
    state.language = next.language;
    state.category = next.category;
    state.city = next.city;
    if (refs.search) refs.search.value = state.query;
    pendingScroll = {
      scrollY: next.scrollY,
      scrollTop: next.scrollTop,
      navScrollLeft: next.navScrollLeft,
    };
    rebuildFilterOptions();
    renderResults();
    scheduleOnlineSearch();
    if (loaded && !loading) applyPendingScroll();
    if (activeLoad) {
      try { await activeLoad; } catch { /* loadCatalog handles visible errors */ }
    }
    if (facetsLoad) {
      try { await facetsLoad; } catch { /* facets are optional */ }
    }
    if (!destroyed && loaded && !loading && pendingScroll) applyPendingScroll();
  }

  // ---------------------------------------------------------------------------
  // Persistent shell
  // ---------------------------------------------------------------------------

  const navSpecs = [
    ['recommended', '推荐'],
    ['domestic', '国内'],
    ['global', '全球'],
    ['city', '城市'],
    ['category', '分类'],
    ['favorites', '收藏'],
    ['recent', '最近收听'],
  ];

  const nav = h('nav', { class: 'radio-nav', 'aria-label': '电台分类视图' });
  refs.nav = nav;
  for (const [scope, label] of navSpecs) {
    const button = h('button', {
      type: 'button',
      class: 'radio-nav-item',
      'data-radio-scope': scope,
      'aria-pressed': 'false',
    }, label);
    bind(button, 'click', () => {
      state.scope = scope;
      state.region = '';
      state.language = '';
      state.category = '';
      state.city = '';
      renderResults();
      scheduleOnlineSearch();
    });
    navButtons.set(scope, button);
    nav.append(button);
  }

  const sidebar = h('aside', { class: 'radio-sidebar' },
    h('div', { class: 'radio-brand' },
      h('span', { class: 'radio-brand-mark', 'aria-hidden': 'true' }, 'FM'),
      h('span', { class: 'radio-brand-copy' },
        h('strong', {}, '电台'),
        h('small', {}, '轻量音乐应用'),
      ),
    ),
    nav,
    h('div', { class: 'radio-sidebar-foot' },
      h('span', { class: 'radio-sidebar-foot-dot', 'aria-hidden': 'true' }),
      h('span', {}, '直播电台'),
    ),
  );

  const titleId = 'radio-main-title';
  refs.search = h('input', {
    type: 'search',
    class: 'radio-search-input',
    placeholder: '搜索电台、地区、分类或标签',
    'aria-label': '搜索电台',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  refs.searchClear = h('button', {
    type: 'button',
    class: 'radio-search-clear',
    'data-radio-action': 'clear-search',
    'aria-label': '清除搜索',
    hidden: true,
  }, '×');
  refs.refreshButton = h('button', {
    type: 'button',
    class: 'radio-button radio-refresh-button',
    'data-radio-action': 'refresh',
  }, '刷新目录');
  refs.playbackNotice = h('p', { class: 'radio-playback-notice', role: 'status', 'aria-live': 'polite', hidden: true });

  const hero = h('header', { class: 'radio-hero' },
    h('div', { class: 'radio-hero-copy' },
      h('span', { class: 'radio-eyebrow' }, 'MYTV RADIO'),
      h('h1', { id: titleId }, '电台'),
      h('p', {}, '发现正在直播的声音，选台即播。'),
    ),
    h('div', { class: 'radio-hero-actions' },
      h('label', { class: 'radio-search' }, refs.search, refs.searchClear),
      refs.refreshButton,
    ),
  );

  refs.recentEmptyText = h('span', {}, '播放电台后会记录在这里，并随账号同步。');
  refs.recentEmpty = h('div', { class: 'radio-recent-empty' },
    h('span', { class: 'radio-recent-mark', 'aria-hidden': 'true' }, '◷'),
    h('div', {},
      h('strong', {}, '还没有最近收听'),
      refs.recentEmptyText,
    ),
  );
  refs.recentGrid = h('div', {
    class: 'radio-grid radio-recent-grid',
    'data-radio-section': 'recent',
    hidden: true,
  });
  const recentSection = h('section', { class: 'radio-recent', 'aria-labelledby': 'radio-recent-title' },
    h('div', { class: 'radio-section-head' },
      h('div', {},
        h('h2', { id: 'radio-recent-title' }, '最近收听'),
        h('p', {}, '继续最近听过的电台'),
      ),
    ),
    refs.recentEmpty,
    refs.recentGrid,
  );

  refs.categoryGrid = h('div', { class: 'radio-category-grid' });
  refs.categoriesSection = h('section', { class: 'radio-categories', 'aria-labelledby': 'radio-category-title' },
    h('div', { class: 'radio-section-head' },
      h('div', {},
        h('h2', { id: 'radio-category-title' }, '分类'),
        h('p', {}, '按内容类型浏览'),
      ),
    ),
    refs.categoryGrid,
  );

  refs.regionSelect = h('select', { class: 'radio-select', 'aria-label': '按地区筛选' },
    h('option', { value: '' }, '全部地区'));
  refs.languageSelect = h('select', { class: 'radio-select', 'aria-label': '按语言筛选' },
    h('option', { value: '' }, '全部语言'));
  refs.categorySelect = h('select', { class: 'radio-select', 'aria-label': '按分类筛选' },
    h('option', { value: '' }, '全部分类'));
  refs.citySelect = h('select', { class: 'radio-select', 'aria-label': '按城市筛选' },
    h('option', { value: '' }, '全部城市'));
  refs.cityFilter = h('label', { class: 'radio-filter' },
    h('span', {}, '城市'),
    refs.citySelect,
  );
  refs.clearFilters = h('button', {
    type: 'button',
    class: 'radio-button radio-clear-filters',
    'data-radio-action': 'clear-filters',
    hidden: true,
  }, '清除筛选');
  refs.resultSummary = h('span', { class: 'radio-result-summary' }, '');
  refs.status = h('p', { class: 'radio-status', role: 'status', 'aria-live': 'polite' }, '');
  refs.grid = h('div', { class: 'radio-grid' });
  refs.feedback = h('div', { class: 'radio-feedback' });
  refs.stationsSection = h('section', { class: 'radio-stations', 'aria-labelledby': 'radio-stations-title' },
    h('div', { class: 'radio-section-head radio-stations-head' },
      h('div', {},
        h('h2', { id: 'radio-stations-title' }, '全部电台'),
        h('p', {}, '公开目录元数据'),
      ),
      h('div', { class: 'radio-stations-count' }, refs.resultSummary),
    ),
    h('div', { class: 'radio-filters' },
      h('label', { class: 'radio-filter' },
        h('span', {}, '地区'),
        refs.regionSelect,
      ),
      h('label', { class: 'radio-filter' },
        h('span', {}, '语言'),
        refs.languageSelect,
      ),
      h('label', { class: 'radio-filter' },
        h('span', {}, '分类'),
        refs.categorySelect,
      ),
      refs.cityFilter,
      refs.clearFilters,
    ),
    refs.status,
    refs.playbackNotice,
    refs.feedback,
    refs.grid,
  );

  refs.onlineSummary = h('span', { class: 'radio-result-summary' }, '');
  refs.onlineStatus = h('p', { class: 'radio-status', role: 'status', 'aria-live': 'polite' }, '');
  refs.onlineNotices = h('div', { class: 'radio-online-notices' });
  refs.onlineFeedback = h('div', { class: 'radio-feedback' });
  refs.onlineGrid = h('div', { class: 'radio-grid radio-online-grid' });
  refs.onlineSection = h('section', {
    class: 'radio-stations radio-online',
    'data-radio-section': 'online',
    'aria-labelledby': 'radio-online-title',
    hidden: true,
  },
    h('div', { class: 'radio-section-head radio-stations-head' },
      h('div', {},
        h('h2', { id: 'radio-online-title' }, '在线目录'),
        h('p', {}, '搜索更多在线电台'),
      ),
      h('div', { class: 'radio-stations-count' }, refs.onlineSummary),
    ),
    refs.onlineNotices,
    refs.onlineStatus,
    refs.onlineFeedback,
    refs.onlineGrid,
  );

  const main = h('div', { class: 'radio-main' },
    hero,
    recentSection,
    refs.categoriesSection,
    refs.stationsSection,
    refs.onlineSection,
  );
  const view = h('div', { class: 'radio-app' }, sidebar, main);

  // Persistent event bindings.
  bind(refs.search, 'input', () => {
    state.query = refs.search.value || '';
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.search, 'search', () => {
    state.query = refs.search.value || '';
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.searchClear, 'click', () => {
    state.query = '';
    refs.search.value = '';
    renderResults();
    scheduleOnlineSearch();
    refs.search.focus?.();
  });
  bind(refs.refreshButton, 'click', () => { void refresh(); });
  bind(refs.regionSelect, 'change', () => {
    state.region = refs.regionSelect.value || '';
    if (state.scope === 'domestic' || state.scope === 'global' || state.scope === 'city') {
      state.scope = 'recommended';
    }
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.languageSelect, 'change', () => {
    state.language = refs.languageSelect.value || '';
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.categorySelect, 'change', () => {
    state.category = refs.categorySelect.value || '';
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.citySelect, 'change', () => {
    state.city = refs.citySelect.value || '';
    renderResults();
  });
  bind(refs.clearFilters, 'click', () => {
    state.scope = 'recommended';
    state.query = '';
    state.region = '';
    state.language = '';
    state.category = '';
    state.city = '';
    refs.search.value = '';
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.grid, 'keydown', event => {
    const key = event?.key;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    const cards = [...localCardRecords.values()].map(record => record.card);
    if (!cards.length) return;
    let target = event.target;
    while (target && target !== refs.grid && !target.getAttribute?.('data-radio-id')) {
      target = target.parentNode;
    }
    const index = cards.indexOf(target);
    if (index < 0) return;
    let next = index;
    if (key === 'ArrowLeft') next = Math.max(0, index - 1);
    else if (key === 'ArrowRight') next = Math.min(cards.length - 1, index + 1);
    else if (key === 'Home') next = 0;
    else if (key === 'End') next = cards.length - 1;
    if (next === index && key !== 'Home' && key !== 'End') return;
    event.preventDefault?.();
    cards[next]?.focus?.();
  });

  root.replaceChildren(view);

  try {
    unsubscribeSession = session?.subscribe?.(nextState => updateCurrentFromSession(nextState));
  } catch { /* the page remains usable without session updates */ }
  updateCurrentFromSession(session?.getState?.());

  // Reflect initial/restored controls immediately, then load the catalog.
  readLibraryState();
  if (library && typeof library.subscribe === 'function') {
    try {
      libraryUnsubscribe = library.subscribe(event => {
        if (destroyed) return;
        const kinds = Array.isArray(event?.kinds) ? event.kinds : [];
        if (kinds.length && !kinds.some(kind => kind === 'radioFav' || kind === 'radioRecent')) return;
        const changed = readLibraryState();
        if (!changed) return;
        if (state.scope === 'favorites' || state.scope === 'recent') renderResults();
        else {
          updateFavoriteButtons();
          renderRecentSection();
        }
      });
    } catch { /* library updates remain optional */ }
  }
  if (refs.search) refs.search.value = state.query;
  updateNav();
  updateSearchClear();
  renderResults();
  renderOnline();
  void loadCatalog();
  void loadFacets();
  scheduleOnlineSearch();
  scheduleAutoRefresh();
  const visibilityTarget = typeof document !== 'undefined' ? document : null;
  const onVisibilityChange = () => {
    if (destroyed) return;
    if (pageHidden()) {
      clearAutoRefreshTimer();
      return;
    }
    if (!autoRefreshTimer) scheduleAutoRefresh();
  };
  if (visibilityTarget && typeof visibilityTarget.addEventListener === 'function') {
    visibilityTarget.addEventListener('visibilitychange', onVisibilityChange);
    visibilityOff = () => {
      try { visibilityTarget.removeEventListener('visibilitychange', onVisibilityChange); } catch { /* ignore detached document */ }
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    requestSeq += 1;
    facetsSeq += 1;
    autoRefreshSeq += 1;
    if (activeController) {
      try { activeController.abort(); } catch { /* ignore aborts */ }
      activeController = null;
    }
    if (facetsController) {
      try { facetsController.abort(); } catch { /* ignore aborts */ }
      facetsController = null;
    }
    activeLoad = null;
    facetsLoad = null;
    cancelOnlineWork();
    clearAutoRefreshTimer();
    if (autoRefreshController) {
      try { autoRefreshController.abort(); } catch { /* ignore aborts */ }
      autoRefreshController = null;
    }
    for (const controller of healthControllers.values()) {
      try { controller?.abort(); } catch { /* ignore aborts */ }
    }
    healthControllers.clear();
    healthResults.clear();
    try { visibilityOff?.(); } catch { /* ignore listener cleanup failures */ }
    visibilityOff = null;
    if (playbackNoticeTimer) {
      clearTimeout(playbackNoticeTimer);
      playbackNoticeTimer = 0;
    }
    try { unsubscribeSession?.(); } catch { /* ignore unsubscribe failures */ }
    unsubscribeSession = null;
    try { libraryUnsubscribe?.(); } catch { /* ignore library unsubscribe failures */ }
    libraryUnsubscribe = null;
    releaseScoped(resultOffs);
    releaseScoped(categoryOffs);
    releaseScoped(feedbackOffs);
    releaseScoped(onlineOffs);
    releaseScoped(onlineFeedbackOffs);
    releaseScoped(recentOffs);
    for (const off of [...listenerOffs]) {
      try { off(); } catch { /* keep cleanup moving */ }
    }
    listenerOffs.clear();
    localCardRecords.clear();
    onlineCardRecords.clear();
    recentCardRecords.clear();
    knownEntries.clear();
    categoryButtons.clear();
    navButtons.clear();
    root.replaceChildren();
  }

  return { destroy, refresh, capture, restore };
}
