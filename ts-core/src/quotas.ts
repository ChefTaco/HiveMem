/**
 * Per-principal limits on records that two write routes keep: multimodal references are stored
 * until an administrator removes them, and each negotiation request queues a conflict scan.
 * Without a limit one credential could grow the store or the queue without bound.
 */

/** `HIVEMEM_MULTIMODAL_REFERENCES_PER_PRINCIPAL` when unset. */
export const DEFAULT_MULTIMODAL_REFERENCES_PER_PRINCIPAL = 1000;
/** `HIVEMEM_OPEN_NEGOTIATIONS_PER_PRINCIPAL` when unset. */
export const DEFAULT_OPEN_NEGOTIATIONS_PER_PRINCIPAL = 20;
/** Largest serialized `metadata` of one multimodal reference, in bytes. */
export const MULTIMODAL_REFERENCE_METADATA_MAX_BYTES = 16 * 1024;
const MAX_QUOTA = 1_000_000;

export interface PrincipalQuotas {
  /** Multimodal references one principal may have stored; 0 turns the limit off. */
  multimodalReferencesPerPrincipal: number;
  /** Negotiation jobs one principal may have pending or running; 0 turns the limit off. */
  openNegotiationsPerPrincipal: number;
}

/** A quota setting: a positive integer, or 0 to turn the limit off. */
export function quotaFromEnv(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > MAX_QUOTA) throw new Error(`${name} must be an integer from 0 (off) to ${MAX_QUOTA}`);
  return value;
}

export function principalQuotasFromEnv(env: NodeJS.ProcessEnv = process.env): PrincipalQuotas {
  return {
    multimodalReferencesPerPrincipal: quotaFromEnv("HIVEMEM_MULTIMODAL_REFERENCES_PER_PRINCIPAL", env.HIVEMEM_MULTIMODAL_REFERENCES_PER_PRINCIPAL, DEFAULT_MULTIMODAL_REFERENCES_PER_PRINCIPAL),
    openNegotiationsPerPrincipal: quotaFromEnv("HIVEMEM_OPEN_NEGOTIATIONS_PER_PRINCIPAL", env.HIVEMEM_OPEN_NEGOTIATIONS_PER_PRINCIPAL, DEFAULT_OPEN_NEGOTIATIONS_PER_PRINCIPAL),
  };
}

/** A principal has reached one of its quotas (HTTP 429). */
export class QuotaExceededError extends Error {
  readonly status = 429;

  constructor(message: string) {
    super(message);
    this.name = "QuotaExceededError";
  }
}
