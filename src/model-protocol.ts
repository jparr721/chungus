import { record } from "./config.ts";

/** Model output failed the declared reply contract. This must not be confused
 * with a failed provider, filesystem operation or independent verifier. */
export class ModelProtocolError extends Error {
  override readonly name = "ModelProtocolError";
}

export function modelReplyRecord(value: unknown, label: string): Record<string, unknown> {
  try { return record(value, label); }
  catch (error) { throw new ModelProtocolError(error instanceof Error ? error.message : `Invalid ${label}`); }
}
