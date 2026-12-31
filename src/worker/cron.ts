import type { Env } from "./env";
import { runDailySubscriptionRefresh } from "./lib/vod-refresh";

export default {
  async scheduled(_controller, env, _ctx) {
    const result = await runDailySubscriptionRefresh(env, { now: Date.now(), actorId: null });
    console.log("mytv_daily_refresh", JSON.stringify({
      day: result.day,
      processed: result.processed,
      skipped: result.skipped,
      ok: result.ok,
      partial: result.partial,
      failed: result.failed,
    }));
  },
} satisfies ExportedHandler<Env>;
