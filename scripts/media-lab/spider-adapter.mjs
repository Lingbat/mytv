// Offline fixture projections. No registration, media URL, request or playback grant.
const SOURCE_ID = 'spider-fixture';
const SOURCE_NAME = 'Spider fixture';
const MAX_ROWS = 500;

function fail(code = 'invalid_response') {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function result(response) {
  if (response?.ok === false) {
    const code = response.error?.code;
    if (code === 'timeout' || code === 'invalid_request') fail(code);
  }
  if (response?.ok !== true || !response.data || typeof response.data !== 'object') fail();
  return response.data;
}

function fixtureId(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) fail();
  return SOURCE_ID + ':' + value;
}

function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 120
      || /[\u0000-\u001f\u007f]|:\/\//.test(value)) fail();
  return value.trim();
}

function uniqueRows(rows, project) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) fail();
  const items = rows.map(project);
  if (new Set(items.map(item => item.id)).size !== items.length) fail();
  return items;
}

function card(item) {
  return {
    id: fixtureId(item?.id),
    sourceId: SOURCE_ID,
    source: SOURCE_NAME,
    name: label(item.title),
  };
}

export function spiderList(response) {
  const list = uniqueRows(result(response).items, item => {
    const entry = card(item);
    return { ...entry, options: [{ id: entry.id, sourceId: entry.sourceId, source: entry.source }] };
  });
  return { list, more: false };
}

export function spiderDetail(response, selectedItem) {
  const data = result(response);
  const entry = card(data);
  if (entry.id !== selectedItem?.id) fail();
  const episodeRefs = uniqueRows(data.episodes, episode => ({
    id: fixtureId(episode?.id),
    label: label(episode.title),
  }));
  return {
    ...entry,
    episodes: episodeRefs.map(episode => episode.label),
    episodesCount: episodeRefs.length,
    related: [],
    episodeRefs,
  };
}

export function spiderCandidates(response, detail, episodeIndex) {
  const data = result(response);
  if (!Number.isInteger(episodeIndex) || episodeIndex < 0) fail();
  const episode = detail?.episodeRefs?.[episodeIndex];
  if (detail?.id !== fixtureId(data.itemId) || episode?.id !== fixtureId(data.episodeId)) fail();
  const candidates = uniqueRows(data.lines, (line, lineIndex) => {
    if (typeof line?.target !== 'string' || !/^fixture:[a-z][a-z0-9-]{0,63}$/.test(line.target)) fail();
    return { id: fixtureId(line.id), label: label(line.title), lineIndex, status: 'fixture_only', playable: false };
  });
  return {
    sourceId: SOURCE_ID,
    itemId: detail.id,
    episodeId: episode.id,
    episodeIndex,
    lineCount: candidates.length,
    candidates,
  };
}
