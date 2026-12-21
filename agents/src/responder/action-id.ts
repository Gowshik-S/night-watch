import { createHash } from "node:crypto";
import type { ActionKind } from "@night-watch/shared";

/**
 * Deterministic action ID from (incident, action kind, target, decision sequence number): the same
 * decision always produces the same IDs, so applying it again is a no-op here, in the demo shop and
 * in the ssh-trap.
 */
export function actionIdFor(
  incidentId: number,
  kind: ActionKind,
  target: string,
  decisionSeq: number,
): string {
  const digest = createHash("sha256")
    .update(`${String(incidentId)}|${kind}|${target}|${String(decisionSeq)}`, "utf8")
    .digest("hex");
  return `nw-${digest.slice(0, 40)}`;
}
