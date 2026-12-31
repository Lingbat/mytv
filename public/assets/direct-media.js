function directMediaKind(value) {
  return value === 'hls' || value === 'progressive' ? value : '';
}

export function normalizeDirectGrant(grant) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant) || grant.mode !== 'direct') return null;
  if (typeof grant.url !== 'string' || !grant.url.trim()) return null;

  let url;
  try {
    url = new URL(grant.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;

  const hasKind = grant.kind !== undefined && grant.kind !== '';
  const hasFormat = grant.format !== undefined && grant.format !== '';
  const kind = directMediaKind(grant.kind);
  const format = directMediaKind(grant.format);
  if ((hasKind && !kind) || (hasFormat && !format)) return null;
  if (kind && format && kind !== format) return null;
  const resolved = kind || format;
  if (!resolved) return null;

  return { url: url.href, kind: resolved };
}
