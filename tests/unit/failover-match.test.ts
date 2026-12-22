import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { canRecoverMedia, matchBackupEpisode } = await import(
  pathToFileURL(resolve('public/assets/failover-match.js')).href
) as {
  canRecoverMedia: (input: { status?: number; reason?: string }) => boolean;
  matchBackupEpisode: (current: any, candidate: any, index: number) => number;
};

const film = (sourceId: string, overrides: Record<string, unknown> = {}) => ({
  id: sourceId + ':1', sourceId, name: '示例剧', year: '2024', type: '电视剧',
  episodes: ['第1集', '第2集'], ...overrides,
});

describe('matchBackupEpisode', () => {
  it.each([
    ['唯一分集编号', film('a'), film('b', { episodes: ['第2集', '第1集'] }), 0, 1],
    ['来源相同', film('a'), film('a'), 0, -1],
    ['年份不同', film('a'), film('b', { year: '2023' }), 0, -1],
    ['类型不同', film('a'), film('b', { type: '电影' }), 0, -1],
    ['缺少元数据', film('a', { year: '' }), film('b'), 0, -1],
    ['外部 ID 冲突', film('a', { externalIds: { tmdb: '1' } }), film('b', { externalIds: { tmdb: '2' } }), 0, -1],
    ['季号错误', film('a', { episodes: ['第2季第1集'] }), film('b', { episodes: ['第1季第1集'] }), 0, -1],
    ['重复编号有歧义', film('a', { episodes: ['第1集'] }), film('b', { episodes: ['第1集', '第1集'] }), 0, -1],
    ['预告片', film('a', { episodes: ['第1集'] }), film('b', { episodes: ['第1集预告'] }), 0, -1],
    ['列表位置不可匹配', film('a', { episodes: ['特别篇'] }), film('b', { episodes: ['特别篇'] }), 0, -1],
    ['私密拒绝', film('a', { private: true }), film('b'), 0, -1],
  ])('%s', (_name, current, candidate, index, expected) => {
    expect(matchBackupEpisode(current, candidate, index)).toBe(expected);
  });
});

describe('canRecoverMedia', () => {
  it.each([
    ['network', true], ['timeout', true], ['decode', true], ['segment', true],
    ['permission', false], ['quota', false], ['rate limit', false], ['cancelled', false],
  ])('%s', (reason, expected) => expect(canRecoverMedia({ reason })).toBe(expected));
  it.each([401, 403, 429])('denies HTTP %s', status => expect(canRecoverMedia({ status, reason: 'network' })).toBe(false));
});
