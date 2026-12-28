// Fixed synthetic QuickJS rule only; no source input, host functions or network.
import { readFileSync } from 'node:fs';
import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';

const request = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
const cases = new Map([
  ['{"op":"list"}', 'list'],
  ['{"op":"detail","id":"item-1"}', 'detail'],
  ['{"op":"play","id":"episode-1"}', 'play'],
  ['{"op":"timeout"}', 'timeout'],
]);
const op = cases.get(request);
if (!op) {
  console.log('{"ok":false,"error":{"code":"invalid_request"}}');
} else {
  const wasm = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = wasm.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = performance.now() + 200;
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const vm = runtime.newContext();
  try {
    // op comes only from the map above, never from a user's code or path.
    const result = vm.evalCode(`
      if (typeof fetch !== 'undefined' || typeof process !== 'undefined') throw Error('host access');
      const rule = {
        list: () => ({items:[{id:'item-1',title:'Sample'}]}),
        detail: () => ({id:'item-1',episodes:[{id:'episode-1',title:'Episode'}]}),
        play: () => ({candidate:'fixture:synthetic'}),
        timeout: () => { while (true) {} },
      };
      JSON.stringify({ok:true,data:rule.${op}()});
    `, 'fixed-fixture.js');
    const handle = result.error ?? result.value;
    try {
      if (result.error) {
        const error = vm.dump(handle);
        if (op !== 'timeout' || !/interrupted/i.test(String(error?.message))) {
          throw new Error('synthetic rule failed');
        }
        console.log('{"ok":false,"error":{"code":"timeout"}}');
      } else console.log(vm.getString(handle));
    } finally { handle.dispose(); }
  } finally { vm.dispose(); runtime.dispose(); }
}
