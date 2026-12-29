// Lightweight radio browser view. Catalog metadata is rendered with text nodes
// only; playback, leases and media elements remain owned by AudioSession.

import { createSessionCatalogCache } from './catalog-cache.js';
import { createListPosition } from './navigation.js';

const radioCatalogCache = createSessionCatalogCache({ maxEntries: 24, maxEntryChars: 600_000 });
const SCOPES = new Set(['recommended', 'category', 'region', 'favorites', 'recent']);
const DOMESTIC_GEO_RE = /(北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆|香港|澳门|台湾)/;
const ONLINE_SEARCH_DEBOUNCE_MS = 350;
const ONLINE_SEARCH_LIMIT = 16;
const ONLINE_SEARCH_TIMEOUT_MS = 8000;
const AUTO_REFRESH_MS = 5 * 60 * 1000;
const HEALTH_CHECK_CLIENT_TIMEOUT_MS = 12000;
const MUSIC_CATEGORY = '音乐';
const MUSIC_STYLES = Object.freeze(['流行', '经典', '爵士', '电子', '放克', '舞曲', '90年代', '老歌', '氛围', '放松', '华语', '精选']);
const DOMESTIC_REGION_FALLBACK = '全国/其他';
const DOMESTIC_FALLBACK_REGION_KEYS = new Set(
  ['全国', '全国/其他', '全国其他', '其他', '未知', '海外', '中国', '中国大陆', '中国内地', 'cn', 'china'].map(value => value.toLocaleLowerCase()),
);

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
const MUSIC_STYLE_MAP = new Map(MUSIC_STYLES.map(label => [normKey(label), label]));
const musicStyleLabel = value => MUSIC_STYLE_MAP.get(normKey(value)) || '';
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

const stationText = value => typeof value === 'string' && !/\b(?:https?|ftp|rtmp|magnet|data|blob):|(?:^|\s)\/\/\S|\/p\/media\//i.test(value)
  ? value : '';
const stationTexts = values => Array.isArray(values) ? values.map(stationText).filter(Boolean) : [];
const stationId = value => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? value : '';

function projectRadioFacets(payload) {
  if (!Array.isArray(payload?.countries) || !Array.isArray(payload.languages) || !Array.isArray(payload.genres) ||
      payload.stale === true) return undefined;
  return {
    countries: payload.countries.map(value => isObject(value)
      ? { code: stationText(value.code), name: stationText(value.name) }
      : stationText(value)),
    languages: stationTexts(payload.languages),
    genres: stationTexts(payload.genres),
  };
}

function projectRadioStation(station) {
  const id = stationId(station?.id);
  const title = stationText(station?.title);
  if (!id || !title || station.type !== 'radio' || !Array.isArray(station.streams)) return undefined;
  const artwork = station.artwork === '/api/radio/art/' + encodeURIComponent(id) ? station.artwork : '';
  if (station.artwork && !artwork) return undefined;
  const streams = station.streams.map(stream => ({
    id: stationId(stream?.id),
    codec: stationText(stream?.codec),
    bitrateKbps: Number.isFinite(stream?.bitrateKbps) ? stream.bitrateKbps : null,
    protocol: stationText(stream?.protocol),
    hls: stream?.hls === true,
  }));
  if (streams.some(stream => !stream.id)) return undefined;
  return {
    id, title, type: 'radio', streams, artwork,
    sourceId: stationText(station.sourceId),
    sourceItemId: stationText(station.sourceItemId),
    isLive: station.isLive === true,
    countryCode: stationText(station.countryCode),
    countryName: stationText(station.countryName),
    region: stationText(station.region),
    city: stationText(station.city),
    languages: stationTexts(station.languages),
    genres: stationTexts(station.genres),
    frequency: stationText(station.frequency),
    description: stationText(station.description),
    capabilities: {
      seekable: false,
      hasLyrics: false,
      hasQualityOptions: false,
      hasAlternativeStreams: station.capabilities?.hasAlternativeStreams === true,
    },
  };
}

function projectRadioDirectory(payload, search = false) {
  if (!Array.isArray(payload?.stations) || payload.stale === true) return undefined;
  const stations = payload.stations.map(projectRadioStation);
  if (stations.some(station => !station)) return undefined;
  if (search) {
    return {
      stations,
      unsupportedCount: Number.isFinite(payload.unsupportedCount) ? payload.unsupportedCount : 0,
      hasMore: payload.hasMore === true,
      source: stationText(payload.source),
    };
  }
  const facets = projectRadioFacets(payload.facets);
  if (stations.length && facets) return { stations, facets };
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
    let explicitRegionKey = regionName ? regionAliases.get(normKey(regionName)) || '' : '';
    if (regionName && !explicitRegionKey) {
      // station.region (e.g. 河北 / 山东 / 海外) must be a first-class region option
      // so the left directory tree can filter by province/country instead of
      // only by country code.
      const existingRegion = regions.find(option => !option.code
        && (normKey(option.key) === normKey(regionName) || normKey(option.label) === normKey(regionName)));
      if (existingRegion) {
        explicitRegionKey = existingRegion.key;
      } else {
        explicitRegionKey = regionName;
        regions.push({ key: regionName, label: regionName, code: '' });
      }
      regionAliases.set(normKey(regionName), explicitRegionKey);
      regionAliases.set(normKey(explicitRegionKey), explicitRegionKey);
    }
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
      countryName: countryOption?.label || countryName || countryCode,
      regionName,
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
  const limitText = (input, max = 300) => typeof input === 'string' ? input.slice(0, max) : '';
  const number = input => Number.isFinite(Number(input)) && Number(input) > 0 ? Number(input) : 0;
  const rawScope = typeof value.scope === 'string' ? value.scope : 'recommended';
  const legacyRegion = limitText(value.region, 160);
  const legacyCity = limitText(value.city, 160);
  let scope = 'recommended';
  let category = limitText(value.category, 160);
  let subcategory = limitText(value.subcategory, 160);
  let regionGroup = value.regionGroup === 'domestic' || value.regionGroup === 'global' ? value.regionGroup : '';
  let regionKey = limitText(value.regionKey, 160);
  let pendingRegion = false;

  const adoptCategory = () => {
    scope = 'category';
    const style = musicStyleLabel(category);
    if (style && normKey(category) !== normKey(MUSIC_CATEGORY)) {
      subcategory = subcategory || style;
      category = MUSIC_CATEGORY;
    }
  };

  if (rawScope === 'domestic') {
    scope = 'region'; regionGroup = 'domestic'; regionKey = ''; category = ''; subcategory = '';
  } else if (rawScope === 'global') {
    scope = 'region'; regionGroup = 'global'; regionKey = ''; category = ''; subcategory = '';
  } else if (rawScope === 'city') {
    scope = 'region'; regionGroup = 'domestic'; regionKey = legacyCity; pendingRegion = Boolean(legacyCity);
    category = ''; subcategory = '';
  } else if (rawScope === 'favorites' || rawScope === 'recent') {
    scope = rawScope; category = ''; subcategory = ''; regionGroup = ''; regionKey = '';
  } else if (rawScope === 'category') {
    if (category) adoptCategory();
    else if (legacyRegion) {
      scope = 'region'; regionKey = legacyRegion; pendingRegion = true;
    }
  } else if (rawScope === 'region') {
    scope = 'region';
    if (!regionGroup && !regionKey) scope = 'recommended';
    else if (!regionGroup) pendingRegion = true;
  } else if (rawScope === 'recommended') {
    if (category) adoptCategory();
    else if (regionGroup || regionKey) {
      scope = 'region';
      if (!regionGroup) pendingRegion = true;
    } else if (legacyRegion) {
      scope = 'region'; regionKey = legacyRegion; pendingRegion = true;
    }
  } else if (category) {
    adoptCategory();
  } else if (legacyRegion) {
    scope = 'region'; regionKey = legacyRegion; pendingRegion = true;
  }

  if (scope === 'category' && !category) scope = 'recommended';
  if (scope === 'category' || scope === 'recommended') {
    regionGroup = ''; regionKey = ''; pendingRegion = false;
  }
  if (scope === 'region') { category = ''; subcategory = ''; }
  return {
    v: 2,
    scope,
    query: limitText(value.query),
    language: limitText(value.language, 160),
    category,
    subcategory,
    regionGroup,
    regionKey,
    pendingRegion,
    scrollY: number(value.scrollY),
    scrollTop: number(value.scrollTop),
    navScrollLeft: number(value.navScrollLeft),
    ...(isObject(value.anchor) ? {anchor: value.anchor} : {}),
    ...(isObject(value.focus) ? {focus: value.focus} : {}),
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
  const listPosition = createListPosition(root, {
    anchorSelector: '.radio-station-card[data-radio-id]',
    anchorKey: node => node.getAttribute('data-radio-origin') + '|' + node.getAttribute('data-radio-id'),
    focusAttributes: ['data-radio-focus'],
  });
  const state = {
    scope: initial?.scope || 'recommended',
    query: initial?.query || '',
    language: initial?.language || '',
    category: initial?.category || '',
    subcategory: initial?.subcategory || '',
    regionGroup: initial?.regionGroup || '',
    regionKey: initial?.regionKey || '',
    pendingRegion: Boolean(initial?.pendingRegion),
  };
  let catalog = { entries: [], regions: [], languages: [], categories: [], cities: [], countryCodeByName: new Map() };
  let remoteFacets = { countries: [], languages: [], categories: [] };
  let filterOptions = { languages: [] };
  let directory = { categories: [], regions: { domestic: [], global: [], totals: { domestic: 0, global: 0 } } };
  const directoryNodes = new Map();
  const branchRecords = new Map();
  const expandedBranches = new Set();
  let directoryOpen = false;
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
  let pendingPosition = listPosition.prepare(initial);
  let facetsReady = false;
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
  const directoryOffs = [];
  const filterChipOffs = [];
  const feedbackOffs = [];
  const onlineOffs = [];
  const onlineFeedbackOffs = [];
  const recentOffs = [];
  const localCardRecords = new Map();
  const onlineCardRecords = new Map();
  const recentCardRecords = new Map();
  const knownEntries = new Map();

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

  function applyPendingPosition() {
    if (!pendingPosition || loading || !facetsReady) return;
    const {position} = pendingPosition;
    const needsOnline = position.anchor?.key?.startsWith?.('online|') ||
      position.focus?.key?.startsWith?.('online|');
    if (needsOnline && online.loading) return;
    if (listPosition.apply(pendingPosition) && refs.nav) refs.nav.scrollLeft = position.navScrollLeft;
    pendingPosition = null;
  }

  function capture() {
    const position = listPosition.capture();
    return {
      v: 2,
      scope: state.scope,
      query: state.query.slice(0, 300),
      language: state.language,
      category: state.category,
      subcategory: state.subcategory,
      regionGroup: state.regionGroup,
      regionKey: state.regionKey,
      scrollY: position.scrollY,
      scrollTop: position.scrollTop,
      ...(position.anchor ? {anchor: position.anchor} : {}),
      ...(position.focus ? {focus: position.focus} : {}),
      navScrollLeft: position.navScrollLeft ?? (Math.max(0, Number(refs.nav?.scrollLeft) || 0)),
    };
  }

  function clearDirectorySelection() {
    state.category = '';
    state.subcategory = '';
    state.regionGroup = '';
    state.regionKey = '';
    state.pendingRegion = false;
  }

  function hasActiveFilters() {
    return Boolean(text(state.query) || text(state.language) || state.scope !== 'recommended');
  }

  function nodeLabel() {
    if (state.scope === 'category') return state.subcategory ? `${state.category} · ${state.subcategory}` : state.category;
    if (state.scope === 'region') {
      const group = state.regionGroup === 'domestic' ? '国内' : state.regionGroup === 'global' ? '海外' : '地区';
      return state.regionKey ? `${group} · ${state.regionKey}` : group;
    }
    if (state.scope === 'favorites') return '收藏';
    if (state.scope === 'recent') return '最近收听';
    return '推荐';
  }

  function updateNav() {
    for (const [, record] of directoryNodes) {
      const active = Boolean(record.isCurrent && record.isCurrent());
      setClassFlag(record.button, 'is-active', active);
      if (record.isAncestor) setClassFlag(record.button, 'is-ancestor', !active && record.isAncestor());
      if (active) record.button.setAttribute('aria-current', 'true');
      else record.button.removeAttribute('aria-current');
      record.button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    for (const [branchId, record] of branchRecords) {
      const expanded = expandedBranches.has(branchId);
      record.toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      record.toggle.setAttribute('aria-label', `${expanded ? '收起' : '展开'}${record.label}`);
      record.sublist.hidden = !expanded;
    }
    if (refs.drawerToggle) {
      refs.drawerToggle.setAttribute('aria-expanded', directoryOpen ? 'true' : 'false');
    }
    if (refs.drawerToggleLabel) refs.drawerToggleLabel.textContent = `目录：${nodeLabel()}`;
  }

  function updateSearchClear() {
    if (refs.searchClear) refs.searchClear.hidden = !state.query;
  }

  function activeFilterChips() {
    const chips = [];
    if (state.scope === 'category' && state.category) {
      const path = state.subcategory ? `${state.category} › ${state.subcategory}` : state.category;
      chips.push({ kind: 'node', label: `内容分类：${path}` });
    } else if (state.scope === 'region') {
      const group = state.regionGroup === 'domestic' ? '国内' : state.regionGroup === 'global' ? '海外' : '';
      const path = [group, state.regionKey].filter(Boolean).join(' › ') || '全部地区';
      chips.push({ kind: 'node', label: `地区：${path}` });
    } else if (state.scope === 'favorites') {
      chips.push({ kind: 'node', label: '收藏' });
    } else if (state.scope === 'recent') {
      chips.push({ kind: 'node', label: '最近收听' });
    }
    if (state.language) chips.push({ kind: 'language', label: `语言：${state.language}` });
    if (state.query) chips.push({ kind: 'query', label: `搜索：${state.query}` });
    return chips;
  }

  function renderActiveFilters() {
    releaseScoped(filterChipOffs);
    if (!refs.activeFilters) return;
    const chips = activeFilterChips();
    refs.activeFilters.replaceChildren();
    refs.activeFilters.hidden = chips.length === 0;
    if (refs.clearFilters) refs.clearFilters.hidden = chips.length === 0;
    for (const chip of chips) {
      const button = h('button', {
        type: 'button',
        class: 'radio-filter-chip',
        'data-radio-filter-chip': chip.kind,
        'aria-label': `移除筛选：${chip.label}`,
      },
        h('span', { class: 'radio-filter-chip-label' }, chip.label),
        h('span', { class: 'radio-filter-chip-x', 'aria-hidden': 'true' }, '×'),
      );
      bind(button, 'click', () => removeFilterChip(chip.kind), filterChipOffs);
      refs.activeFilters.append(button);
    }
    if (chips.length && refs.clearFilters) refs.activeFilters.append(refs.clearFilters);
  }

  function removeFilterChip(kind) {
    if (kind === 'language') {
      state.language = '';
    } else if (kind === 'query') {
      state.query = '';
      if (refs.search) refs.search.value = '';
    } else {
      state.scope = 'recommended';
      clearDirectorySelection();
    }
    syncFilterControls();
    updateNav();
    renderResults();
    scheduleOnlineSearch();
  }

  function resetAllFilters() {
    state.scope = 'recommended';
    state.query = '';
    state.language = '';
    clearDirectorySelection();
    if (refs.search) refs.search.value = '';
    syncFilterControls();
    updateNav();
    renderResults();
    scheduleOnlineSearch();
  }

  function selectDirectoryNode(node) {
    if (destroyed || !isObject(node)) return;
    const scope = SCOPES.has(node.scope) ? node.scope : 'recommended';
    state.scope = scope;
    if (scope === 'category') {
      state.category = text(node.category) || state.category;
      state.subcategory = text(node.subcategory);
      state.regionGroup = '';
      state.regionKey = '';
      state.pendingRegion = false;
      if (state.category) expandedBranches.add('category:' + normKey(state.category));
    } else if (scope === 'region') {
      state.regionGroup = node.regionGroup === 'domestic' || node.regionGroup === 'global'
        ? node.regionGroup
        : '';
      state.regionKey = text(node.regionKey);
      state.category = '';
      state.subcategory = '';
      state.pendingRegion = false;
      if (state.regionGroup) expandedBranches.add('region:' + state.regionGroup);
    } else {
      clearDirectorySelection();
    }
    if (directoryOpen) setDirectoryOpen(false);
    updateNav();
    renderResults();
    scheduleOnlineSearch();
  }

  function toggleBranch(branchId) {
    if (!branchId) return;
    if (expandedBranches.has(branchId)) expandedBranches.delete(branchId);
    else expandedBranches.add(branchId);
    updateNav();
  }

  function activeDirectoryButton() {
    for (const [, record] of directoryNodes) {
      if (record.isCurrent && record.isCurrent()) return record.button;
    }
    return null;
  }

  function setDirectoryOpen(open) {
    directoryOpen = Boolean(open);
    if (refs.sidebar) setClassFlag(refs.sidebar, 'is-open', directoryOpen);
    if (refs.drawerToggle) refs.drawerToggle.setAttribute('aria-expanded', directoryOpen ? 'true' : 'false');
    if (directoryOpen) {
      const target = activeDirectoryButton() || directoryNodes.values().next().value?.button || null;
      target?.focus?.();
    } else {
      refs.drawerToggle?.focus?.();
    }
  }

  function regionSearchCountryCode() {
    if (state.scope !== 'region') return '';
    if (state.regionGroup === 'domestic') {
      if (state.regionKey) {
        const child = directory.regions.domestic.find(item => normKey(item.key) === normKey(state.regionKey));
        if (child?.code) return String(child.code).toUpperCase();
      }
      return 'CN';
    }
    if (state.regionGroup === 'global') {
      if (state.regionKey) {
        const child = directory.regions.global.find(item => normKey(item.key) === normKey(state.regionKey));
        if (child?.code) return String(child.code).toUpperCase();
      }
      return '';
    }
    return '';
  }

  function onlineCriteria() {
    const query = text(state.query);
    const countryCode = regionSearchCountryCode();
    const language = text(state.language);
    const genre = state.scope === 'category' ? text(state.subcategory || state.category) : '';
    return {
      active: query.length >= 2 || Boolean(countryCode || language || genre),
      query,
      countryCode,
      language,
      genre,
    };
  }

  function syncFilterControls() {
    if (refs.languageSelect) {
      refs.languageSelect.value = filterOptions.languages.some(option => option.key === state.language) ? state.language : '';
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
    setPlaybackNotice(sanitizePublicMessage(error?.message, '暂时无法播放这个电台，请稍后重试。'));
  }

  function setPlaybackNotice(message) {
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
      languages: mergeTextOptions(remoteFacets.languages, catalog.languages),
    };
    rebuildSelect(refs.languageSelect, '全部语言', filterOptions.languages);
    if (loaded && facetsReady && state.language) {
      const matched = filterOptions.languages.find(option => normKey(option.key) === normKey(state.language) || normKey(option.label) === normKey(state.language));
      if (matched) state.language = matched.key;
      else if (filterOptions.languages.length) state.language = '';
    }
    syncFilterControls();
  }

  function categoryLabelsOf(entry) {
    const labels = [];
    const seen = new Set();
    for (const value of [
      ...(Array.isArray(entry?.categoryLabels) ? entry.categoryLabels : []),
      ...(Array.isArray(entry?.categoryKeys) ? entry.categoryKeys : []),
    ]) {
      const label = text(value);
      if (!label) continue;
      const key = normKey(label);
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(label);
    }
    return labels;
  }

  /**
   * Split a station's tags into real content types plus music sub-styles.
   * Style tags only attach to the 音乐 branch when the station is music; a
   * non-music station that happens to carry 精选 stays under its own type.
   */
  function entryMusicProfile(entry) {
    const labels = categoryLabelsOf(entry);
    const contents = [];
    const styles = [];
    for (const label of labels) {
      const style = musicStyleLabel(label);
      if (style) {
        if (!styles.includes(style)) styles.push(style);
      } else if (!contents.some(item => normKey(item) === normKey(label))) {
        contents.push(label);
      }
    }
    const hasMusic = contents.some(label => normKey(label) === normKey(MUSIC_CATEGORY));
    const music = hasMusic || (styles.length > 0 && contents.length === 0);
    if (music && !hasMusic) contents.push(MUSIC_CATEGORY);
    return { contents, styles: music ? styles : [], music };
  }

  function domesticRegionLabel(entry) {
    const raw = text(entry?.regionName);
    const normalized = normKey(raw);
    if (!raw || DOMESTIC_FALLBACK_REGION_KEYS.has(normalized)) return DOMESTIC_REGION_FALLBACK;
    // A country-level region (e.g. 中国 or CN) collapses into 全国/其他, while a
    // real province/region that happens to share its name with the country stays.
    if (!DOMESTIC_GEO_RE.test(raw)
      && (normalized === normKey(entry?.countryName) || normalized === normKey(entry?.countryCode))) {
      return DOMESTIC_REGION_FALLBACK;
    }
    return raw;
  }

  function globalRegionLabel(entry) {
    return text(entry?.countryName) || text(entry?.regionName) || text(entry?.countryCode) || '海外其他';
  }

  function entryIsDomestic(entry) {
    // Stations without any geographic metadata fall into 国内 → 全国/其他
    // rather than disappearing from every region node.
    return Boolean(entry?.domestic) || (!entry?.domestic && !entry?.global);
  }

  function buildDirectory(entries) {
    const categoryMap = new Map();
    for (const entry of entries) {
      const profile = entryMusicProfile(entry);
      for (const label of profile.contents) {
        const key = normKey(label);
        let item = categoryMap.get(key);
        if (!item) {
          item = { key: label, label, count: 0, styles: new Map() };
          categoryMap.set(key, item);
        }
        item.count += 1;
      }
      if (profile.music && profile.styles.length) {
        const musicItem = categoryMap.get(normKey(MUSIC_CATEGORY));
        if (musicItem) {
          for (const style of profile.styles) {
            const styleKey = normKey(style);
            musicItem.styles.set(styleKey, (musicItem.styles.get(styleKey) || 0) + 1);
          }
        }
      }
    }
    const categories = [...categoryMap.values()]
      .filter(item => item.count > 0)
      .map(item => ({
        key: item.key,
        label: item.label,
        count: item.count,
        children: MUSIC_STYLES
          .filter(style => item.styles.has(normKey(style)))
          .map(style => ({ key: style, label: style, count: item.styles.get(normKey(style)) })),
      }));
    categories.sort((left, right) => right.count - left.count);

    const domestic = new Map();
    const global = new Map();
    let domesticTotal = 0;
    let globalTotal = 0;
    for (const entry of entries) {
      if (entryIsDomestic(entry)) {
        domesticTotal += 1;
        const label = domesticRegionLabel(entry);
        let item = domestic.get(normKey(label));
        if (!item) {
          item = { key: label, label, count: 0, code: '' };
          domestic.set(normKey(label), item);
        }
        item.count += 1;
        if (!item.code && text(entry.countryCode)) item.code = text(entry.countryCode);
      } else if (entry.global) {
        globalTotal += 1;
        const label = globalRegionLabel(entry);
        let item = global.get(normKey(label));
        if (!item) {
          item = { key: label, label, count: 0, code: '' };
          global.set(normKey(label), item);
        }
        item.count += 1;
        if (!item.code && text(entry.countryCode)) item.code = text(entry.countryCode);
      }
    }
    const sortRegions = map => [...map.values()].sort((left, right) => right.count - left.count);
    return {
      categories,
      regions: {
        domestic: sortRegions(domestic),
        global: sortRegions(global),
        totals: { domestic: domesticTotal, global: globalTotal },
      },
    };
  }

  function resolvePendingRegion() {
    if (!state.pendingRegion || state.scope !== 'region') {
      state.pendingRegion = false;
      return;
    }
    if (!catalog.entries.length) return;
    const raw = normKey(state.regionKey);
    if (!raw) {
      if (!state.regionGroup) state.regionGroup = 'domestic';
      state.pendingRegion = false;
      return;
    }

    const finish = (group, key) => {
      state.regionGroup = group;
      state.regionKey = key;
      state.pendingRegion = false;
    };
    const findChild = (group, label) => directory.regions[group]
      .find(item => normKey(item.key) === normKey(label) || normKey(item.label) === normKey(label));

    // 1) Country-level values that cover a whole group (legacy v1 region="CN" etc.).
    if (['cn', 'chn', 'china', '中国', '中国大陆', '中国内地', '国内'].some(value => normKey(value) === raw)) {
      finish('domestic', '');
      return;
    }
    // 2) HK/MO/TW aliases: 中国香港/中国台湾 must resolve to their 香港/台湾
    //    sub-node rather than falling back to the whole domestic group.
    const regionAliases = [
      { key: '香港', names: ['香港', '中国香港', 'hk', 'hkg'] },
      { key: '澳门', names: ['澳门', '中国澳门', 'mo', 'macau', 'macao'] },
      { key: '台湾', names: ['台湾', '中国台湾', 'tw', 'twn'] },
    ];
    for (const alias of regionAliases) {
      if (!alias.names.some(name => normKey(name) === raw)) continue;
      const child = findChild('domestic', alias.key);
      finish('domestic', child ? child.key : '');
      return;
    }
    // 3) Direct province/country name match (e.g. 河北 / 美国).
    for (const group of ['domestic', 'global']) {
      const child = findChild(group, state.regionKey);
      if (child) {
        finish(group, child.key);
        return;
      }
    }
    // 4) Legacy country code (US/GB/...) mapped through the country facets,
    //    preferring the matching overseas child label; never use ambiguous
    //    per-child codes because many domestic provinces share CN.
    const countryOption = (catalog.regions || []).find(option => option.code && normKey(option.code) === raw);
    if (countryOption) {
      if (['cn', 'chn', 'china'].includes(raw)) {
        finish('domestic', '');
        return;
      }
      const child = findChild('global', countryOption.label) || findChild('domestic', countryOption.label);
      if (child) {
        finish(child && directory.regions.global.includes(child) ? 'global' : 'domestic', child.key);
        return;
      }
    }
    // 5) Old city-scope snapshot: map the city to the region bucket of its station.
    const cityEntry = catalog.entries.find(entry =>
      normKey(entry.cityLabel) === raw || normKey(entry.cityKey) === raw);
    if (cityEntry) {
      const group = entryIsDomestic(cityEntry) ? 'domestic' : 'global';
      const label = group === 'domestic' ? domesticRegionLabel(cityEntry) : globalRegionLabel(cityEntry);
      const child = findChild(group, label);
      finish(group, child ? child.key : '');
      return;
    }
    if (!state.regionGroup) state.regionGroup = 'domestic';
    state.regionKey = '';
    state.pendingRegion = false;
  }

  function ensureActiveBranchExpanded() {
    if (state.scope === 'category' && state.category) expandedBranches.add('category:' + normKey(state.category));
    if (state.scope === 'region' && state.regionGroup) expandedBranches.add('region:' + state.regionGroup);
  }

  function renderDirectory() {
    releaseScoped(directoryOffs);
    directoryNodes.clear();
    branchRecords.clear();
    if (!refs.nav) return;
    refs.nav.replaceChildren();
    if (catalog.entries.length) {
      directory = buildDirectory(catalog.entries);
      resolvePendingRegion();
    } else {
      directory = { categories: [], regions: { domestic: [], global: [], totals: { domestic: 0, global: 0 } } };
    }
    ensureActiveBranchExpanded();

    const addNavButton = (id, attrs, label, count, onSelect, activeCheck, ancestorCheck) => {
      const children = [h('span', { class: 'radio-nav-label' }, label)];
      if (Number.isFinite(count) && count > 0) children.push(h('span', { class: 'radio-nav-count' }, String(count)));
      const button = h('button', {
        type: 'button',
        class: 'radio-nav-item',
        'data-radio-focus': 'directory|' + id,
        'aria-pressed': 'false',
        ...attrs,
      }, ...children);
      bind(button, 'click', event => {
        event?.preventDefault?.();
        onSelect();
      }, directoryOffs);
      directoryNodes.set(id, {
        button,
        isCurrent: activeCheck,
        ...(ancestorCheck ? { isAncestor: ancestorCheck } : {}),
      });
      return button;
    };

    refs.nav.append(addNavButton(
      'recommended',
      { 'data-radio-scope': 'recommended' },
      '推荐', 0,
      () => selectDirectoryNode({ scope: 'recommended' }),
      () => state.scope === 'recommended',
    ));

    if (directory.categories.length) {
      const categoryGroup = h('div', { class: 'radio-nav-group', 'data-radio-group': 'categories' });
      categoryGroup.append(h('div', { class: 'radio-nav-heading' }, '内容分类'));
      for (const category of directory.categories) {
        const branchId = 'category:' + normKey(category.key);
        const parentButton = addNavButton(
          branchId,
          {
            class: 'radio-nav-item radio-nav-branch-button',
            'data-radio-scope': 'category',
            'data-radio-category': category.key,
          },
          category.label, category.count,
          () => selectDirectoryNode({ scope: 'category', category: category.key }),
          () => state.scope === 'category' && normKey(state.category) === normKey(category.key) && !state.subcategory,
          () => state.scope === 'category' && normKey(state.category) === normKey(category.key) && Boolean(state.subcategory),
        );
        if (!category.children.length) {
          categoryGroup.append(parentButton);
          continue;
        }
        const row = h('div', { class: 'radio-nav-branch-row' }, parentButton);
        const toggle = h('button', {
          type: 'button',
          class: 'radio-nav-toggle',
          'data-radio-branch-toggle': branchId,
          'aria-expanded': 'false',
          'aria-label': `展开${category.label}风格`,
        }, '›');
        bind(toggle, 'click', event => {
          event?.preventDefault?.();
          event?.stopPropagation?.();
          toggleBranch(branchId);
        }, directoryOffs);
        row.append(toggle);
        const sublist = h('div', {
          class: 'radio-nav-sublist',
          'data-radio-branch': branchId,
          hidden: true,
        });
        for (const style of category.children) {
          sublist.append(addNavButton(
            'subcategory:' + normKey(category.key) + ':' + normKey(style.key),
            {
              class: 'radio-nav-item radio-nav-subitem',
              'data-radio-scope': 'category',
              'data-radio-category': category.key,
              'data-radio-subcategory': style.key,
            },
            style.label, style.count,
            () => selectDirectoryNode({ scope: 'category', category: category.key, subcategory: style.key }),
            () => state.scope === 'category' && normKey(state.category) === normKey(category.key) && normKey(state.subcategory) === normKey(style.key),
          ));
        }
        branchRecords.set(branchId, { toggle, sublist, label: `${category.label}风格` });
        categoryGroup.append(h('div', { class: 'radio-nav-branch', 'data-radio-branch-id': branchId }, row, sublist));
      }
      refs.nav.append(categoryGroup);
    }

    const regionGroups = [
      { key: 'domestic', label: '国内', children: directory.regions.domestic, total: directory.regions.totals.domestic },
      { key: 'global', label: '海外', children: directory.regions.global, total: directory.regions.totals.global },
    ].filter(group => group.children.length > 0 || group.total > 0);
    if (regionGroups.length) {
      const regionGroup = h('div', { class: 'radio-nav-group', 'data-radio-group': 'regions' });
      regionGroup.append(h('div', { class: 'radio-nav-heading' }, '地区'));
      for (const group of regionGroups) {
        const branchId = 'region:' + group.key;
        const parentButton = addNavButton(
          branchId,
          {
            class: 'radio-nav-item radio-nav-branch-button',
            'data-radio-scope': 'region',
            'data-radio-region-group': group.key,
          },
          group.label, group.total,
          () => selectDirectoryNode({ scope: 'region', regionGroup: group.key, regionKey: '' }),
          () => state.scope === 'region' && state.regionGroup === group.key && !state.regionKey,
          () => state.scope === 'region' && state.regionGroup === group.key && Boolean(state.regionKey),
        );
        if (!group.children.length) {
          regionGroup.append(parentButton);
          continue;
        }
        const row = h('div', { class: 'radio-nav-branch-row' }, parentButton);
        const toggle = h('button', {
          type: 'button',
          class: 'radio-nav-toggle',
          'data-radio-branch-toggle': branchId,
          'aria-expanded': 'false',
          'aria-label': `展开${group.label}地区`,
        }, '›');
        bind(toggle, 'click', event => {
          event?.preventDefault?.();
          event?.stopPropagation?.();
          toggleBranch(branchId);
        }, directoryOffs);
        row.append(toggle);
        const sublist = h('div', { class: 'radio-nav-sublist', 'data-radio-branch': branchId, hidden: true });
        for (const child of group.children) {
          sublist.append(addNavButton(
            'region:' + group.key + ':' + normKey(child.key),
            {
              class: 'radio-nav-item radio-nav-subitem',
              'data-radio-scope': 'region',
              'data-radio-region-group': group.key,
              'data-radio-region-key': child.key,
            },
            child.label, child.count,
            () => selectDirectoryNode({ scope: 'region', regionGroup: group.key, regionKey: child.key }),
            () => state.scope === 'region' && state.regionGroup === group.key && normKey(state.regionKey) === normKey(child.key),
          ));
        }
        branchRecords.set(branchId, { toggle, sublist, label: `${group.label}地区` });
        regionGroup.append(h('div', { class: 'radio-nav-branch', 'data-radio-branch-id': branchId }, row, sublist));
      }
      refs.nav.append(regionGroup);
    }

    refs.nav.append(addNavButton(
      'favorites',
      { 'data-radio-scope': 'favorites' },
      '收藏', 0,
      () => selectDirectoryNode({ scope: 'favorites' }),
      () => state.scope === 'favorites',
    ));
    refs.nav.append(addNavButton(
      'recent',
      { 'data-radio-scope': 'recent' },
      '最近收听', 0,
      () => selectDirectoryNode({ scope: 'recent' }),
      () => state.scope === 'recent',
    ));
    updateNav();
  }

  function matchesFilters(entry) {
    if (state.scope === 'category') {
      if (state.category) {
        const profile = entryMusicProfile(entry);
        if (!profile.contents.some(label => normKey(label) === normKey(state.category))) return false;
        if (state.subcategory && !profile.styles.some(style => normKey(style) === normKey(state.subcategory))) return false;
      }
    } else if (state.scope === 'region') {
      if (state.regionGroup === 'domestic') {
        if (!entryIsDomestic(entry)) return false;
        if (state.regionKey) {
          const key = normKey(state.regionKey);
          const inRegionKeys = (entry.regionKeys || []).some(value => normKey(value) === key);
          if (!inRegionKeys && normKey(domesticRegionLabel(entry)) !== key) return false;
        }
      } else if (state.regionGroup === 'global') {
        if (!entry.global) return false;
        if (state.regionKey) {
          const key = normKey(state.regionKey);
          const inRegionKeys = (entry.regionKeys || []).some(value => normKey(value) === key);
          if (!inRegionKeys && normKey(globalRegionLabel(entry)) !== key) return false;
        }
      }
    }
    const language = normKey(state.language);
    if (language && !(entry.languageKeys || []).some(value => value === language || value.includes(language))) return false;
    const query = normKey(state.query);
    if (query && !entry.searchText.includes(query)) return false;
    return true;
  }

  function filteredEntries() {
    if (state.scope === 'favorites') return favoriteEntries.filter(matchesFilters);
    if (state.scope === 'recent') return recentEntries.filter(matchesFilters);
    return catalog.entries.filter(matchesFilters);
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
    return ['没有找到匹配的电台', '试试更换关键词、语言，或在左侧目录切换分类与地区。'];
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
      'data-radio-focus': origin + '|' + entry.id,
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
    let queueButton = null;
    if (typeof session?.appendToQueue === 'function') {
      queueButton = h('button', {
        type: 'button',
        class: 'radio-queue-btn',
        'data-radio-action': 'queue-add',
        'data-radio-focus': origin + '|queue|' + entry.id,
        'aria-label': '加入播放队列：' + entry.title,
        title: '加入播放队列',
      }, '≡+');
      bind(queueButton, 'click', () => {
        const added = session.appendToQueue(entry.item || entry);
        setPlaybackNotice(added ? '已加入播放队列' : '已在播放队列中');
      }, offs);
    }
    const actions = [favoriteButton, healthButton, queueButton].filter(Boolean);
    const shell = actions.length
      ? h('div', { class: 'radio-station-shell' }, card,
        h('div', { class: 'radio-card-actions' }, ...actions), healthStatus)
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
    renderActiveFilters();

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
        bind(back, 'click', () => { resetAllFilters(); }, feedbackOffs);
        actions.push(back);
      } else if (hasActiveFilters()) {
        const clear = h('button', { type: 'button', class: 'radio-button', 'data-radio-action': 'clear-filters' }, '清除筛选');
        bind(clear, 'click', () => {
          resetAllFilters();
          refs.search?.focus?.();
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
    renderOnlineContent();
    applyPendingPosition();
  }

  function renderOnlineContent() {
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

  async function requestOnlineDirectory(url, signal) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const abort = () => controller?.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('在线目录搜索超时，请稍后重试。');
        error.name = 'TimeoutError';
        reject(error);
        abort();
      }, onlineTimeoutMs);
    });
    try {
      if (signal?.aborted) abort();
      return await Promise.race([api(url, { signal: controller?.signal }), deadline]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async function runOnlineSearch(seq, force = false) {
    if (destroyed || seq !== onlineSeq) return;
    const criteria = onlineCriteria();
    if (!criteria.active) {
      resetOnlineState();
      renderOnline();
      return;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    onlineController = controller;
    const url = onlineSearchUrl(criteria);
    const request = (async () => {
      try {
        if (typeof api !== 'function') throw new Error('当前环境无法请求在线目录。');
        const payload = await radioCatalogCache.load(url, signal => requestOnlineDirectory(url, signal ?? controller?.signal), {
          force, project: data => projectRadioDirectory(data, true),
        });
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
        const timeout = err?.name === 'TimeoutError' || /timeout|超时/i.test(firstText(err?.message));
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
          onlineController = null;
        }
        if (onlineRequest === request) onlineRequest = null;
      }
    })();
    onlineRequest = request;
    await request;
  }

  function scheduleOnlineSearch(immediate = false, force = false) {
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
      void runOnlineSearch(seq, force);
      return;
    }
    onlineTimer = setTimeout(() => {
      onlineTimer = 0;
      if (!destroyed && seq === onlineSeq) void runOnlineSearch(seq, force);
    }, ONLINE_SEARCH_DEBOUNCE_MS);
  }

  async function loadCatalog(force = false) {
    if (destroyed) return;
    const seq = ++requestSeq;
    autoRefreshSeq += 1;
    autoRefreshController?.abort();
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
        const url = '/api/radio/catalog';
        const payload = await radioCatalogCache.load(url, signal => api(url, {
          signal: signal ?? controller?.signal,
        }), { force, project: projectRadioDirectory });
        if (destroyed || seq !== requestSeq) return;
        catalog = normalizeCatalog(payload);
        rememberCatalogEntries(catalog.entries);
        loading = false;
        loaded = true;
        errorMessage = '';
        readLibraryState();
        rebuildFilterOptions();
        renderDirectory();
        renderResults();
        if (!force) scheduleOnlineSearch();
        applyPendingPosition();
      } catch (err) {
        if (destroyed || seq !== requestSeq) return;
        if (controller?.signal?.aborted || err?.name === 'AbortError') return;
        loading = false;
        loaded = false;
        errorMessage = sanitizePublicMessage(err?.message, '暂时无法读取电台目录，请稍后重试。');
        renderResults();
        applyPendingPosition();
      } finally {
        if (activeController === controller) activeController = null;
      }
    })();
    activeLoad = request;
    await request;
  }

  async function loadFacets(force = false) {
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
        const url = '/api/radio/facets';
        const payload = await radioCatalogCache.load(url, signal => api(url, {
          signal: signal ?? controller?.signal,
        }), { force, project: projectRadioFacets });
        if (destroyed || seq !== facetsSeq) return;
        remoteFacets = normalizeFacetsPayload(payload);
      } catch (err) {
        if (destroyed || seq !== facetsSeq) return;
        if (controller?.signal?.aborted || err?.name === 'AbortError') return;
        // Facets are optional: keep catalog-derived filters and the local directory.
      } finally {
        if (!destroyed && seq === facetsSeq) {
          facetsController = null;
          facetsReady = true;
          const previousLanguage = state.language;
          rebuildFilterOptions();
          renderResults();
          if (state.language !== previousLanguage) scheduleOnlineSearch();
          applyPendingPosition();
        }
      }
    })();
    facetsLoad = request;
    await request;
  }

  async function refresh() {
    if (destroyed) return;
    await Promise.all([loadCatalog(true), loadFacets(true)]);
    if (!destroyed) scheduleOnlineSearch(true, true);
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
      const url = '/api/radio/catalog';
      const payload = await radioCatalogCache.load(url, signal => api(url, {
        signal: signal ?? controller?.signal,
      }), { force: true, project: projectRadioDirectory });
      if (destroyed || seq !== autoRefreshSeq) return;
      const next = normalizeCatalog(payload);
      // Never replace a loaded catalog with an unexpected empty payload.
      if (!next.entries.length && catalog.entries.length) return;
      catalog = next;
      rememberCatalogEntries(next.entries);
      loading = false;
      loaded = true;
      errorMessage = '';
      const pendingRegionBefore = state.pendingRegion;
      readLibraryState();
      rebuildFilterOptions();
      renderDirectory();
      renderResults();
      if (pendingRegionBefore) scheduleOnlineSearch();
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
    state.language = next.language;
    state.category = next.category;
    state.subcategory = next.subcategory;
    state.regionGroup = next.regionGroup;
    state.regionKey = next.regionKey;
    state.pendingRegion = next.pendingRegion;
    if (refs.search) refs.search.value = state.query;
    pendingPosition = listPosition.prepare(next);
    rebuildFilterOptions();
    renderDirectory();
    renderResults();
    scheduleOnlineSearch();
    applyPendingPosition();
    if (activeLoad) {
      try { await activeLoad; } catch { /* loadCatalog handles visible errors */ }
    }
    if (facetsLoad) {
      try { await facetsLoad; } catch { /* facets are optional */ }
    }
    if (!destroyed) applyPendingPosition();
  }

  // ---------------------------------------------------------------------------
  // Persistent shell
  // ---------------------------------------------------------------------------

  const nav = h('nav', { class: 'radio-nav radio-nav-tree', 'aria-label': '电台目录' });
  refs.nav = nav;

  refs.sidebar = h('aside', { id: 'radio-directory-panel', class: 'radio-sidebar' },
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
    'data-radio-focus': 'search',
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
  refs.drawerToggleLabel = h('span', { class: 'radio-drawer-toggle-label' }, '目录：推荐');
  refs.drawerToggle = h('button', {
    type: 'button',
    class: 'radio-drawer-toggle',
    'data-radio-action': 'toggle-directory',
    'aria-expanded': 'false',
    'aria-controls': 'radio-directory-panel',
  },
    h('span', { class: 'radio-drawer-toggle-icon', 'aria-hidden': 'true' }, '☰'),
    refs.drawerToggleLabel,
  );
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

  refs.languageSelect = h('select', {
    class: 'radio-select', 'aria-label': '按语言筛选', 'data-radio-focus': 'language',
  },
    h('option', { value: '' }, '全部语言'));
  refs.activeFilters = h('div', {
    class: 'radio-active-filters',
    'data-radio-active-filters': '',
    hidden: true,
  });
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
        h('span', {}, '语言'),
        refs.languageSelect,
      ),
    ),
    refs.activeFilters,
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
    refs.drawerToggle,
    hero,
    recentSection,
    refs.stationsSection,
    refs.onlineSection,
  );
  const view = h('div', { class: 'radio-app' }, refs.sidebar, main);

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
  bind(refs.drawerToggle, 'click', () => { setDirectoryOpen(!directoryOpen); });
  bind(refs.languageSelect, 'change', () => {
    state.language = refs.languageSelect.value || '';
    renderResults();
    scheduleOnlineSearch();
  });
  bind(refs.clearFilters, 'click', () => { resetAllFilters(); });
  bind(view, 'keydown', event => {
    if (event?.key === 'Escape' && !event.defaultPrevented && directoryOpen) {
      event.preventDefault?.();
      setDirectoryOpen(false);
    }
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
  renderDirectory();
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
    listPosition.destroy();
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
    releaseScoped(directoryOffs);
    releaseScoped(filterChipOffs);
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
    directoryNodes.clear();
    branchRecords.clear();
    root.replaceChildren();
  }

  return { destroy, refresh, capture, restore };
}
