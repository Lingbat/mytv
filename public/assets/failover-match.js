const clean = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') : '';

function kind(value) {
  const s = clean(value);
  if (/综艺|variety|show/.test(s)) return 'show';
  if (/动漫|动画|anime/.test(s)) return 'anime';
  if (/纪录|记录|documentary|doc/.test(s)) return 'doc';
  if (/电视剧|连续剧|剧集|series|^tv$|剧$/.test(s)) return 'tv';
  if (/片|电影|movie|film/.test(s)) return 'movie';
  return '';
}

function filmKey(film) {
  const title = clean(film?.name);
  const year = String(film?.year ?? '').trim();
  const type = kind(film?.type);
  if (!title || !/^\d{4}$/.test(year) || !type) return '';
  return JSON.stringify([title, year, type]);
}

function externalIds(film) {
  const raw = film?.externalIds;
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw).filter(([, value]) => value != null && String(value).trim())
    .map(([key, value]) => [key.toLowerCase(), String(value).trim().toLowerCase()]);
}

function number(label) {
  const text = String(label ?? '').normalize('NFKC');
  if (/预告|花絮|幕后|特辑|删减|导演剪辑|加长版/i.test(text)) return null;
  const match = /第\s*(\d+)\s*季\s*第\s*(\d+)\s*集|S(\d+)\s*E(\d+)/i.exec(text);
  if (match) return `${Number(match[1] ?? match[3])}:${Number(match[2] ?? match[4])}`;
  const episode = /^\s*(?:第|EP?)?\s*(\d+)\s*(?:集|期|话)?\s*$/i.exec(text);
  return episode ? `0:${Number(episode[1])}` : null;
}

export function matchBackupEpisode(current, candidate, index) {
  if (!current || !candidate || !Number.isInteger(index) || index < 0 || !Array.isArray(current.episodes) || !Array.isArray(candidate.episodes)) return -1;
  if (current.private === true || candidate.private === true || current.isPrivate === true || candidate.isPrivate === true) return -1;
  if (!current.sourceId || !candidate.sourceId || current.sourceId === candidate.sourceId) return -1;
  if (!filmKey(current) || filmKey(current) !== filmKey(candidate)) return -1;
  if (!current.episodes[index]) return -1;
  if ([current,candidate].some(f=>f.privateEnabled || f.mature || (f.ratingClass && f.ratingClass!=='general'))) return -1;
  const left = externalIds(current), right = externalIds(candidate);
  if (left.some(([key, value]) => right.some(([otherKey, otherValue]) => key === otherKey && value !== otherValue))) return -1;
  const feature = label => /^(正片|全片|电影|完整版|main|feature|fullmovie)$/i.test(clean(label));
  if(kind(current.type)==='movie' && current.episodes.length===1 && candidate.episodes.length===1 &&
     feature(current.episodes[0]) && feature(candidate.episodes[0]))return 0;
  const target = number(current.episodes[index]);
  if (!target || current.episodes.filter(e=>number(e)===target).length!==1) return -1;
  const found = candidate.episodes.map((label, i) => number(label) === target ? i : -1).filter(i => i >= 0);
  return found.length === 1 ? found[0] : -1;
}

export function canRecoverMedia({ status, reason } = {}) {
  const why = String(reason ?? '').toLowerCase();
  if (/permission|forbidden|unauthor|quota|limit|rate|cancel|denied|权限|额度|频率|取消/.test(why)) return false;
  if ([401,402,403,407,429].includes(Number(status))) return false;
  return /network|timeout|decode|segment|fragment|网络|超时|解码|分片/.test(why);
}
