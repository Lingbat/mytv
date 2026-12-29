// Local stdio experiment: fixed fixtures only. Never expose this process to a network.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const commands = {
  jvm: ['java', ['-Xmx32m', join(dir, 'SpiderContract.java')]],
  quickjs: [process.execPath, [join(dir, 'spider-contract.mjs')]],
};
const requests = new Map([
  ['list', '{"op":"list"}'],
  ['detail', '{"op":"detail","id":"item-1"}'],
  ['play', '{"op":"play","id":"episode-1"}'],
  ['timeout', '{"op":"timeout"}'],
]);
const MAX_LINE = 512, MAX_ACTIVE = 2, MAX_QUEUE = 8, DEADLINE_MS = 5000;
let active = 0, buffer = Buffer.alloc(0), discarding = false, closing = false;
const queue = [], children = new Set();
const send = (id, result) => process.stdout.write(JSON.stringify({ id, ...result }) + '\n');
const error = code => ({ ok: false, error: { code } });
function pump() {
  while (!closing && active < MAX_ACTIVE && queue.length) run(queue.shift());
  if (!active && !queue.length && closing) process.exit(0);
}
function run({ id, engine, op }) {
  active++;
  const [command, args] = commands[engine];
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  children.add(child);
  let output = Buffer.alloc(0), reason;
  const timer = setTimeout(() => { reason = 'timeout'; child.kill('SIGKILL'); }, DEADLINE_MS);
  child.stdout.on('data', chunk => {
    if (output.length + chunk.length > 4096) { reason = 'invalid_response'; child.kill('SIGKILL'); }
    else output = Buffer.concat([output, chunk]);
  });
  child.on('error', () => { reason = 'worker_error'; });
  child.stdin.on('error', () => {});
  child.stdin.end(requests.get(op) + '\n');
  child.on('close', code => {
    clearTimeout(timer); children.delete(child); active--;
    let result;
    try {
      if (reason || code !== 0) throw Error();
      result = JSON.parse(output.toString('utf8'));
      if (typeof result?.ok !== 'boolean') throw Error();
    } catch { result = error(reason || 'worker_error'); }
    send(id, result); pump();
  });
}
function accept(line) {
  let req;
  try { req = JSON.parse(line.toString('utf8')); } catch { send(null, error('invalid_request')); return; }
  const id = req?.id;
  if (!Number.isSafeInteger(id) || id < 0 || !Object.hasOwn(commands, req.engine)
      || !requests.has(req.op) || Object.keys(req).sort().join(',') !== 'engine,id,op') {
    send(Number.isSafeInteger(id) && id >= 0 ? id : null, error('invalid_request')); return;
  }
  if (active >= MAX_ACTIVE && queue.length >= MAX_QUEUE) { send(id, error('busy')); return; }
  queue.push(req); pump();
}
process.stdin.on('data', chunk => {
  for (const byte of chunk) {
    if (byte === 10) {
      if (discarding) send(null, error('invalid_request'));
      else accept(buffer);
      buffer = Buffer.alloc(0); discarding = false;
    } else if (!discarding) {
      if (buffer.length >= MAX_LINE) { buffer = Buffer.alloc(0); discarding = true; }
      else buffer = Buffer.concat([buffer, Buffer.from([byte])]);
    }
  }
});
process.stdin.on('end', () => {
  if (buffer.length || discarding) send(null, error('invalid_request'));
  // Drain accepted requests after EOF.
  const finish = setInterval(() => { if (!active && !queue.length) { clearInterval(finish); closing = true; pump(); } }, 10);
});
process.on('SIGTERM', () => { closing = true; for (const child of children) child.kill('SIGKILL'); process.exit(0); });
