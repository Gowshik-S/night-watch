import { createHash } from "node:crypto";

const PDF_MAGIC = Buffer.from("%PDF-", "latin1");
const PAGE_OBJECT = /\/Type\s*\/Page(?![a-zA-Z])/g;
export const MAX_PAGES = 2000;

/** True when the bytes start with the PDF header `%PDF-`. */
export function isPdf(bytes: Buffer): boolean {
  return bytes.length >= PDF_MAGIC.length && bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
}

/** A rough page count: page objects in the file, at least 1. Good enough for fake orders. */
export function countPages(bytes: Buffer): number {
  const matches = bytes.toString("latin1").match(PAGE_OBJECT)?.length ?? 0;
  return Math.min(MAX_PAGES, Math.max(1, matches));
}

export function fileId(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface WorkCost {
  /** Simulated milliseconds of work per KiB uploaded. */
  readonly msPerKib: number;
  readonly maxMs: number;
}

export const DEFAULT_WORK_COST: WorkCost = { msPerKib: 0.5, maxMs: 2000 };

/** How long processing an upload of `bytes` should take: proportional to size, bounded. */
export function simulatedWorkMs(bytes: number, cost: WorkCost = DEFAULT_WORK_COST): number {
  return Math.min(cost.maxMs, Math.round((bytes / 1024) * cost.msPerKib));
}
