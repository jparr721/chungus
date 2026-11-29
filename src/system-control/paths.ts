import { join } from "node:path";
import { OBJECT_ID } from "../pi/workspace.ts";

const namePart = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const modelSegment = /^(?!\.{1,2}$)[A-Za-z0-9_.:@+~-]+$/;

export function modelParts(value: string): [string, string] {
  const [provider, ...segments] = value.split("/");
  if (!provider || !namePart.test(provider) || !segments.length || !segments.every(segment => modelSegment.test(segment)))
    throw new Error("Use a provider/model identifier");
  return [provider, segments.join("/")];
}

export function builderKey(value: string): string {
  if (value === "none") return value;
  const [provider, id] = modelParts(value);
  return provider + "__" + encodeURIComponent(id);
}

export function mapPath(maps: string, repository: string, commit: string, builder: string): string {
  if (!OBJECT_ID.test(commit)) throw new Error("Use an exact commit ID");
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts.every(part => namePart.test(part))) throw new Error("Use an owner/repository name");
  return join(maps, parts.join("__"), commit, builderKey(builder) + ".jsonl");
}
