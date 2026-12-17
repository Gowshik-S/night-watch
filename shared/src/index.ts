export { readPort } from "./env.js";
export { buildFakePdf } from "./fake-pdf.js";
export {
  closeOnSignals,
  createHealthServer,
  healthStatus,
  listeningPort,
  startHealthServer,
  type HealthStatus,
} from "./health.js";
export { isMainModule, runIfMain, runService } from "./service.js";
export { IDENTIFIER_PATTERN, identifierSchema, isoTimestampSchema } from "./schemas/common.js";
export {
  REQUEST_OUTCOMES,
  USER_AGENT_CLASSES,
  outcomeFor,
  parseRequestLogLine,
  requestLogLineSchema,
  type RequestLogLine,
  type RequestOutcome,
  type UserAgentClass,
} from "./schemas/request-log.js";
export {
  LIMIT_KINDS,
  MAX_LIMIT_DURATION_MS,
  expiryProblem,
  limitRequestSchema,
  limitSchema,
  type Limit,
  type LimitKind,
  type LimitRequest,
} from "./schemas/limits.js";
export {
  ATTACK_TYPES,
  BLOCKING_ACTIONS,
  COMMANDER_ACTIONS,
  MAX_EVIDENCE_CHARS,
  MAX_PROPOSED_DURATION_SECONDS,
  VERDICTS,
  analysisSchema,
  isBlocking,
  proposalSchema,
  type Analysis,
  type AttackType,
  type CommanderAction,
  type Proposal,
  type Verdict,
} from "./schemas/agents.js";
export {
  EXPECTED_VERDICT,
  EXPECTED_VERDICTS,
  TRAFFIC_PATTERNS,
  isTrafficPattern,
  trafficTruthLineSchema,
  type ExpectedVerdict,
  type TrafficPattern,
  type TrafficTruthLine,
} from "./schemas/traffic-truth.js";
