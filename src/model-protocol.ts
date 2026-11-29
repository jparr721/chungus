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

/** A JSON object reply, bare or as one complete fenced block (```json … ```). A fence
 * is formatting, not a contract violation; prose around the object still is. */
export function parseModelJson(text: string, role: string): Record<string, unknown> {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(trimmed);
  let value: unknown;
  try { value = JSON.parse(fenced ? fenced[1]! : trimmed) as unknown; }
  catch { throw new ModelProtocolError(`${role} returned invalid JSON`); }
  return modelReplyRecord(value, `${role} reply`);
}
