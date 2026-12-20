import type {Env} from '../env';
export async function disabledSources(env:Env):Promise<string[]> {
  try {
    return (await env.DB.prepare('SELECT provider FROM vod_disabled').all<{provider:string}>()).results.map(r=>r.provider);
  } catch(e) {
    if(String(e).includes("no such table: vod_disabled")) return [];
    throw e;
  }
}
