import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { spiderList, spiderDetail, spiderCandidates } from './spider-adapter.mjs';

const child = spawn(process.execPath, ['scripts/media-lab/spider-service.mjs']);
let output = '';
child.stdout.setEncoding('utf8'); child.stdout.on('data', s => { output += s; });
const requests = [];
for (const engine of ['jvm', 'quickjs']) for (const op of ['list', 'detail', 'play', 'timeout']) {
  requests.push({ id: requests.length, engine, op });
}
child.stdin.write(requests.map(JSON.stringify).join('\n') + '\n');
child.stdin.write(JSON.stringify({ id: 50, engine: 'jvm', op: 'other' }) + '\n');
child.stdin.write('x'.repeat(513) + '\n');
child.stdin.end();
const [code] = await once(child, 'close');
assert.equal(code, 0);
const rows = output.trim().split('\n').map(JSON.parse);
assert.equal(rows.length, 10);
const byId = new Map(rows.map(({ id, ...result }) => [id, result]));
for (const base of [0, 4]) {
  const list = spiderList(byId.get(base));
  const detail = spiderDetail(byId.get(base + 1), list.list[0]);
  assert.equal(spiderCandidates(byId.get(base + 2), detail, 0).lineCount, 2);
  assert.equal(byId.get(base + 3).error.code, 'timeout');
}
assert.equal(byId.get(50).error.code, 'invalid_request');
assert.equal(byId.get(null).error.code, 'invalid_request');
console.log('Both isolated engines, projections, timeout and input bounds passed');

const overloaded = spawn(process.execPath, ['scripts/media-lab/spider-service.mjs']);
let overloadedOutput = '';
overloaded.stdout.setEncoding('utf8'); overloaded.stdout.on('data', s => { overloadedOutput += s; });
overloaded.stdin.end(Array.from({ length: 12 }, (_, id) => JSON.stringify({ id, engine: 'quickjs', op: 'timeout' })).join('\n') + '\n');
assert.equal((await once(overloaded, 'close'))[0], 0);
const overloadRows = overloadedOutput.trim().split('\n').map(JSON.parse);
assert.equal(overloadRows.filter(row => row.error?.code === 'busy').length, 2);
assert.equal(overloadRows.filter(row => row.error?.code === 'timeout').length, 10);
console.log('Queue bound and overload rejection passed');
