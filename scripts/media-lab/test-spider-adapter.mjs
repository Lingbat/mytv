import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mergeCandidates } from '../../public/assets/vod.js';
import { spiderCandidates, spiderDetail, spiderList } from './spider-adapter.mjs';

const fixture = JSON.parse(readFileSync(0, 'utf8'));
const list = spiderList(fixture.list);
assert.equal(list.more, false);
const cards = mergeCandidates(list.list);
assert.equal(cards.length, 1);
const item = cards[0];
assert.equal(item.name, 'Sample');
assert.equal(item.options[0].id, item.id);
assert.equal(item.options[0].sourceId, item.sourceId);

const detail = spiderDetail(fixture.detail, item);
assert.equal(detail.id, item.id);
assert.deepEqual(detail.episodes, ['Episode 1', 'Episode 2']);
assert.equal(detail.episodesCount, 2);
assert.deepEqual(detail.related, []);

const candidates = spiderCandidates(fixture.play, detail, 0);
assert.deepEqual(candidates, {
  sourceId: item.sourceId,
  itemId: item.id,
  episodeId: detail.episodeRefs[0].id,
  episodeIndex: 0,
  lineCount: 2,
  candidates: [
    { id: 'spider-fixture:line-1', label: 'Primary', lineIndex: 0, status: 'fixture_only', playable: false },
    { id: 'spider-fixture:line-2', label: 'Backup', lineIndex: 1, status: 'fixture_only', playable: false },
  ],
});
assert.doesNotMatch(JSON.stringify(candidates), /fixture:synthetic|fixture:backup|leaseId/);
assert.throws(() => spiderList(fixture.unknown), { code: 'invalid_request' });
assert.throws(() => spiderDetail(fixture.missing, item), { code: 'invalid_request' });
assert.throws(() => spiderCandidates(fixture.timeout, detail, 0), { code: 'timeout' });
assert.throws(() => spiderDetail(fixture.detail, { id: 'another-id' }), { code: 'invalid_response' });
assert.throws(() => spiderCandidates(fixture.play, detail, 1), { code: 'invalid_response' });

const duplicate = structuredClone(fixture.detail);
duplicate.data.episodes[1].id = duplicate.data.episodes[0].id;
assert.throws(() => spiderDetail(duplicate, item), { code: 'invalid_response' });
const unexpectedTarget = structuredClone(fixture.play);
unexpectedTarget.data.lines[0].target = 'https://media.example.invalid/test';
assert.throws(() => spiderCandidates(unexpectedTarget, detail, 0), { code: 'invalid_response' });
