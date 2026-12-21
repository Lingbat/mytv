import type { Env } from "../env";

export interface AuditGuard {
  /** Trusted SQL predicate appended after `WHERE`; never accept user input here. */
  sql: string;
  params: unknown[];
}

/** Build the audit INSERT statement so core writes can include it in one D1 batch. */
export function auditStatement(
  env: Env,
  actorId: string | null,
  action: string,
  targetType: string | null,
  targetId: string | null,
  detail?: unknown,
  guard?: AuditGuard,
): D1PreparedStatement {
  const values = [
    crypto.randomUUID(),
    actorId,
    action,
    targetType,
    targetId,
    detail === undefined ? null : JSON.stringify(detail),
    Date.now(),
  ];
  if (!guard) {
    return env.DB.prepare(
      `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(...values);
  }
  return env.DB.prepare(
    `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
  ).bind(...values, ...guard.params);
}

export async function writeAudit(
  env: Env,
  actorId: string | null,
  action: string,
  targetType: string | null,
  targetId: string | null,
  detail?: unknown,
): Promise<void> {
  await auditStatement(env, actorId, action, targetType, targetId, detail).run();
}
