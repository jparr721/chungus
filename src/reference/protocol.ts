import data from "./gvs5h-v2.json" with { type: "json" };

/** One paper role: its temperature, whether it writes the solution, and the headers its strict-format rule names. */
export interface PaperRoleSettings {
  readonly temperature: number;
  readonly writes?: boolean;
  readonly strictSections?: readonly string[];
}

type Protocol = Omit<typeof data, "roles"> & {
  readonly roles: { readonly [Role in keyof typeof data.roles]: PaperRoleSettings };
};

/** GVS5H v2 protocol: every paper prompt, temperature, limit, task string and feedback template.
 * The values are data in gvs5h-v2.json, checked against upstream by the parity test. */
export const protocol: Protocol = data;

/** Replace {name} placeholders in a protocol template in one pass; inserted values are never re-scanned. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match);
}
