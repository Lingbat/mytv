import type { Env } from "../env";

export async function writeAudit(
  env: Env,
  actorId: string | null,
  action: string,
  targetType: string | null,
  targetId: string | null,
  detail?: unknown,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      actorId,
      action,
      targetType,
      targetId,
      detail === undefined ? null : JSON.stringify(detail),
      Date.now(),
    )
    .run();
}
