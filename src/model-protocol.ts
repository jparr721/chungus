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

/** A bare JSON reply or one complete fenced block. Prose around the JSON still violates the contract. */
function modelJsonValue(text: string, role: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(trimmed);
  try { return JSON.parse(fenced ? fenced[1]! : trimmed) as unknown; }
  catch { throw new ModelProtocolError(`${role} returned invalid JSON`); }
}

export function parseModelJson(text: string, role: string): Record<string, unknown> {
  return modelReplyRecord(modelJsonValue(text, role), `${role} reply`);
}

export function parseModelJsonArray(text: string, role: string): unknown[] {
  const value = modelJsonValue(text, role);
  if (!Array.isArray(value)) throw new ModelProtocolError(`${role} reply must be an array`);
  return value;
}
