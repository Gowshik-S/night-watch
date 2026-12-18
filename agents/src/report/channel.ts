import type { NightSummary } from "./summary.js";

/** A written report, ready to deliver. */
export interface RenderedReport {
  readonly nightId: string;
  readonly headline: string;
  readonly markdown: string;
  readonly summary: NightSummary;
  /** Where the full report file is, for links in short messages. */
  readonly reportPath: string;
  readonly sha256: string;
  /** True when an earlier send was interrupted, so this one may arrive twice. */
  readonly resend?: boolean;
}

/** One way of delivering the report. `send` throws when it fails; its result is a short detail. */
export interface DeliveryChannel {
  readonly name: string;
  /** Set when the channel can't send at all (not built or not configured): it is skipped. */
  readonly unavailable?: string;
  send(report: RenderedReport, signal?: AbortSignal): Promise<string>;
}

/**
 * Thrown by a channel stopped by shutdown. `inFlight` means a request was on its way, so it may
 * have arrived: the delivery stays "starting" (uncertain) instead of "failed".
 */
export class DeliveryInterrupted extends Error {
  constructor(readonly inFlight: boolean) {
    super(inFlight ? "stopped in the middle of a send" : "stopped before sending");
    this.name = "DeliveryInterrupted";
  }
}
