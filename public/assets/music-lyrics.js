// Pure LRC parsing/alignment helpers for the music lyrics view (0.15.3b).
// This module has no DOM or storage dependencies so it can be tested alone.

const TIMESTAMP_PATTERN = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const METADATA_TAG_PATTERN = /\[(?:ti|ar|al|by|offset):[^\]]*\]/gi;
const METADATA_LINE_PATTERN = /^(?:\[(?:ti|ar|al|by|offset):[^\]]*\]\s*)+$/i;
const INLINE_WORD_TIMING_TAG_PATTERN = /<\s*-?\d+(?:\s*,\s*-?\d+){1,3}\s*>/g;
const INLINE_WORD_TIMING_PAREN_PATTERN = /\(\s*-?\d+(?:\s*,\s*-?\d+){1,3}\s*\)/g;

function parseTimestamp(minutes, seconds, fraction) {
  const minuteNumber = Number(minutes);
  const secondNumber = Number(seconds);
  if (!Number.isInteger(minuteNumber) || minuteNumber < 0) return null;
  if (!Number.isInteger(secondNumber) || secondNumber < 0 || secondNumber >= 60) return null;
  let fractionNumber = 0;
  if (fraction) {
    const digits = String(fraction).slice(0, 3);
    fractionNumber = Number('0.' + digits);
    if (!Number.isFinite(fractionNumber)) return null;
  }
  return minuteNumber * 60 + secondNumber + fractionNumber;
}

function cleanLine(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanLyricText(value) {
  return cleanLine(
    String(value || '')
      .replace(INLINE_WORD_TIMING_TAG_PATTERN, '')
      .replace(INLINE_WORD_TIMING_PAREN_PATTERN, '')
  );
}

/**
 * Parse LRC text into timed lyric lines.
 *
 * Timed lines are returned as `{ time, text }` (time in seconds), sorted by
 * time. A line can carry several timestamps; each timestamp becomes an entry.
 * Metadata tags are ignored. When no timestamp is present, non-empty plain
 * text is returned with `time: null` so the view can still render it.
 *
 * @param {string} text
 * @returns {{time: number | null, text: string}[]}
 */
export function parseLrc(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const timed = [];
  const plain = [];

  for (const rawLine of normalized.split('\n')) {
    const line = cleanLine(rawLine);
    if (!line) continue;
    if (METADATA_LINE_PATTERN.test(line)) continue;

    const withoutMetadata = line.replace(METADATA_TAG_PATTERN, '');
    const matches = [...withoutMetadata.matchAll(TIMESTAMP_PATTERN)];
    if (!matches.length) {
      const content = cleanLyricText(withoutMetadata);
      if (content) plain.push({ time: null, text: content });
      continue;
    }

    const lyricText = cleanLyricText(withoutMetadata.replace(TIMESTAMP_PATTERN, ''));
    if (!lyricText) continue;
    for (const match of matches) {
      const time = parseTimestamp(match[1], match[2], match[3]);
      if (time === null) continue;
      timed.push({ time, text: lyricText });
    }
  }

  if (timed.length) {
    return timed.sort((left, right) => left.time - right.time);
  }
  return plain;
}

/**
 * Return the index of the lyric line active at `seconds`.
 * Returns -1 before the first timed line, for invalid input, or when there
 * are no timed lines (including plain-text-only lyrics).
 *
 * @param {{time?: number | null}[]} lines
 * @param {number} seconds
 * @returns {number}
 */
export function activeLyricIndex(lines, seconds) {
  if (!Array.isArray(lines) || !lines.length) return -1;
  const currentTime = Number(seconds);
  if (!Number.isFinite(currentTime)) return -1;

  let active = -1;
  let activeTime = -Infinity;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || line.time === null || line.time === undefined) continue;
    const lineTime = Number(line.time);
    if (!Number.isFinite(lineTime) || lineTime > currentTime) continue;
    if (lineTime > activeTime || (lineTime === activeTime && index > active)) {
      active = index;
      activeTime = lineTime;
    }
  }
  return active;
}

/**
 * Attach translation text to parsed original lines. Translation lines are
 * matched by nearest timestamp (within one second); if timestamps cannot be
 * aligned, the two lists fall back to matching by line index.
 *
 * @param {{time?: number | null, text?: string}[]} lines
 * @param {{time?: number | null, text?: string}[]} translations
 * @returns {{time: number | null, text: string, translation: string}[]}
 */
export function alignLyricLines(lines, translations) {
  const original = Array.isArray(lines) ? lines : [];
  const translated = Array.isArray(translations) ? translations : [];
  if (!original.length) return [];

  const timedTranslations = translated.filter(item => item
    && item.time !== null
    && item.time !== undefined
    && Number.isFinite(Number(item.time)));
  let matched = 0;
  const aligned = original.map((line, index) => {
    const lineTime = line && line.time !== null && line.time !== undefined ? Number(line.time) : NaN;
    let translation = '';
    if (Number.isFinite(lineTime) && timedTranslations.length) {
      let best = null;
      let bestDifference = Infinity;
      for (const candidate of timedTranslations) {
        const difference = Math.abs(Number(candidate.time) - lineTime);
        if (difference < bestDifference) {
          best = candidate;
          bestDifference = difference;
        }
      }
      if (best && bestDifference <= 1) {
        translation = cleanLine(best.text);
        if (translation) matched += 1;
      }
    } else if (translated[index]) {
      translation = cleanLine(translated[index].text);
    }
    return {
      time: Number.isFinite(lineTime) ? lineTime : null,
      text: cleanLine(line && line.text),
      translation,
    };
  });

  if (matched === 0 && translated.length) {
    return original.map((line, index) => ({
      time: line && line.time !== null && line.time !== undefined && Number.isFinite(Number(line.time))
        ? Number(line.time)
        : null,
      text: cleanLine(line && line.text),
      translation: cleanLine(translated[index] && translated[index].text),
    }));
  }
  return aligned;
}
