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
 * The values are data in gvs5h-v2.json; its description says which of them the parity test checks against upstream. */
export const protocol: Protocol = data;

/** Replace {name} placeholders in a protocol template in one pass; inserted values are never re-scanned.
 * A placeholder without a value throws, so a template and its caller cannot drift apart silently. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    if (!Object.hasOwn(values, name)) {
      throw new Error(`Protocol template has no value for {${name}}: ${JSON.stringify(template.slice(0, 60))}`);
    }
    return values[name]!;
  });
}
