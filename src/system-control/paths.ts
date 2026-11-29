import { join } from "node:path";
import { OBJECT_ID } from "../pi/workspace.ts";

const idPart = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

export function modelParts(value: string): [string, string] {
  const parts = value.split("/");
  if (parts.length !== 2 || !parts.every(part => idPart.test(part))) throw new Error("Use a provider/model identifier");
  return [parts[0]!, parts[1]!];
}

export function builderKey(value: string): string {
  return value === "none" ? value : modelParts(value).join("__");
}

export function mapPath(maps: string, repository: string, commit: string, builder: string): string {
  if (!OBJECT_ID.test(commit)) throw new Error("Use an exact commit ID");
  return join(maps, modelParts(repository).join("__"), commit, builderKey(builder) + ".jsonl");
}
