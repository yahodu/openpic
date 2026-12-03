/**
 * Template variable diffing (OP-146 §4, contract §9.4, schema §19.2;
 * ADR-1010 §D3).
 *
 * `notificationTemplates.variables[]` must equal the placeholders the copy
 * interpolates, in both directions: a placeholder with no declaration is the
 * template `renderTemplate` throws on at send time, and a declaration the copy
 * never uses means the editor's copy and its contract have drifted. The shipped
 * schema refinement collapses both into one message, so the refusal's
 * `details { missing, unused }` is derived here.
 */

/** Matches a Handlebars-style `{{name}}` / `{{ a.b }}` placeholder. */
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;

/** The two directions of drift between declared variables and the copy. */
export interface TemplateVariableDiff {
  /** Placeholders used in the copy but never declared, sorted. */
  readonly missing: readonly string[];
  /** Declared variables the copy never interpolates, sorted. */
  readonly unused: readonly string[];
}

/**
 * Diff a template's declared variables against the placeholders its copy uses.
 *
 * @param input - The subject and body copy plus the declared variable names.
 * @returns `{ missing, unused }`, each deduplicated and sorted ascending.
 */
export function templateVariableDiff(input: {
  readonly subjectTemplate: string;
  readonly bodyTemplate: string;
  readonly variables: readonly string[];
}): TemplateVariableDiff {
  const used = new Set<string>();
  for (const source of [input.subjectTemplate, input.bodyTemplate]) {
    for (const match of source.matchAll(PLACEHOLDER)) {
      if (match[1] !== undefined) {
        used.add(match[1]);
      }
    }
  }

  const declared = new Set(input.variables);
  const missing = [...used].filter((name) => !declared.has(name)).sort();
  const unused = [...declared].filter((name) => !used.has(name)).sort();

  return { missing, unused };
}
