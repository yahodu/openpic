import { describe, expect, it } from "vitest";

import { templateVariableDiff } from "@/server/admin/template-variables";

/**
 * U2 — template variable diffing (OP-146 §4, contract §9.4, schema §19.2;
 * ADR-1010 §D3).
 *
 * Contract §9.4: "`variables[]` is validated against the template body at save
 * time → `422 template_variable_mismatch` (this is what prevents an email that
 * says \"Hi {{firstName}}\")". Appendix A.8 fixes the refusal's `details` shape
 * as `{ missing: [], unused: [] }`, so the route needs the **two directions**
 * of the drift as data, not just a boolean:
 *
 *   - *missing* — a placeholder the copy uses but `variables[]` never declares.
 *     This is the shipping bug the contract names: rendered at send time, the
 *     renderer throws (`renderTemplate` rejects an undeclared placeholder), so
 *     the notification silently fails or an editor ships a dead template;
 *   - *unused* — a declaration the copy never interpolates. Harmless to render,
 *     but it means the editor's copy and its contract have drifted, and the
 *     preview cannot be trusted to show what the send will say.
 *
 * The shipped `notificationTemplateSchema` already refuses a template whose
 * declared set differs from its used set, but its refinement collapses both
 * directions into one message, so it cannot feed the `details` shape. The route
 * needs the diff itself; pinning it here keeps the `422` body honest.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/template-variables` exports
 * `templateVariableDiff({ subjectTemplate, bodyTemplate, variables })` →
 * `{ missing, unused }`:
 *
 *   - placeholders are Handlebars-style `{{name}}`, tolerating inner spaces
 *     (`{{ firstName }}`) and dotted paths (`{{user.name}}`), in **both**
 *     `subjectTemplate` and `bodyTemplate`;
 *   - `missing` is every placeholder name not declared, `unused` is every
 *     declared name no placeholder uses; both are **deduplicated** and sorted
 *     ascending, so the response body is deterministic;
 *   - an equal pair answers `{ missing: [], unused: [] }` — the empty diff is the
 *     lawful save, not a refusal.
 *
 * The function is pure: no I/O, no clock, no database.
 */

/** The one case shape every assertion below reads: a copy pair plus the diff it must produce. */
interface DiffCase {
  readonly subject: string;
  readonly body: string;
  readonly variables: readonly string[];
  readonly missing: readonly string[];
  readonly unused: readonly string[];
}

/** Run one fixture through the diff. */
function diffOf(fixture: DiffCase): ReturnType<typeof templateVariableDiff> {
  return templateVariableDiff({
    subjectTemplate: fixture.subject,
    bodyTemplate: fixture.body,
    variables: fixture.variables,
  });
}

describe("templateVariableDiff — a consistent template is not a refusal (§9.4)", () => {
  it("U2: reports an empty diff when the declared set equals the placeholders used", () => {
    expect(
      diffOf({
        subject: "Hi {{firstName}}",
        body: "{{eventName}} has new matches for you.",
        variables: ["firstName", "eventName"],
        missing: [],
        unused: [],
      })
    ).toEqual({ missing: [], unused: [] });
  });

  it("U2: reports an empty diff for copy with no placeholders and no variables", () => {
    expect(
      diffOf({
        subject: "Welcome to OpenPic",
        body: "Your account is ready.",
        variables: [],
        missing: [],
        unused: [],
      })
    ).toEqual({ missing: [], unused: [] });
  });

  it("U2: reports an empty diff when a variable is declared and used only in the subject", () => {
    expect(
      diffOf({
        subject: "Hi {{firstName}}",
        body: "Your account is ready.",
        variables: ["firstName"],
        missing: [],
        unused: [],
      })
    ).toEqual({ missing: [], unused: [] });
  });
});

describe("templateVariableDiff — the used-but-undeclared direction (§9.4)", () => {
  it("U2: reports a body placeholder the template never declares", () => {
    expect(
      diffOf({
        subject: "Hi {{firstName}}",
        body: "See you at {{eventName}}.",
        variables: ["firstName"],
        missing: ["eventName"],
        unused: [],
      })
    ).toEqual({ missing: ["eventName"], unused: [] });
  });

  it("U2: reports a subject placeholder the template never declares", () => {
    expect(
      diffOf({
        subject: "{{eventName}} starts soon",
        body: "Open the app for details.",
        variables: [],
        missing: ["eventName"],
        unused: [],
      })
    ).toEqual({ missing: ["eventName"], unused: [] });
  });

  it("U2: counts a placeholder used in both strings once", () => {
    expect(
      diffOf({
        subject: "Hi {{firstName}}",
        body: "{{firstName}}, your event is live.",
        variables: [],
        missing: ["firstName"],
        unused: [],
      })
    ).toEqual({ missing: ["firstName"], unused: [] });
  });

  it("U2: recognises a spaced placeholder", () => {
    expect(
      diffOf({
        subject: "Hi {{ firstName }}",
        body: "Your account is ready.",
        variables: [],
        missing: ["firstName"],
        unused: [],
      })
    ).toEqual({ missing: ["firstName"], unused: [] });
  });

  it("U2: recognises a dotted placeholder as one variable name", () => {
    expect(
      diffOf({
        subject: "Hi {{user.firstName}}",
        body: "Your account is ready.",
        variables: [],
        missing: ["user.firstName"],
        unused: [],
      })
    ).toEqual({ missing: ["user.firstName"], unused: [] });
  });
});

describe("templateVariableDiff — the declared-but-unused direction (§9.4)", () => {
  it("U2: reports a declared variable the copy never interpolates", () => {
    expect(
      diffOf({
        subject: "Hi {{firstName}}",
        body: "Your account is ready.",
        variables: ["firstName", "lastName"],
        missing: [],
        unused: ["lastName"],
      })
    ).toEqual({ missing: [], unused: ["lastName"] });
  });

  it("U2: reports every declared variable when the copy uses none", () => {
    expect(
      diffOf({
        subject: "Welcome to OpenPic",
        body: "Your account is ready.",
        variables: ["eventName", "firstName"],
        missing: [],
        unused: ["eventName", "firstName"],
      })
    ).toEqual({ missing: [], unused: ["eventName", "firstName"] });
  });

  it("U2: lists a name declared twice once", () => {
    expect(
      diffOf({
        subject: "Welcome to OpenPic",
        body: "Your account is ready.",
        variables: ["eventName", "eventName"],
        missing: [],
        unused: ["eventName"],
      })
    ).toEqual({ missing: [], unused: ["eventName"] });
  });
});

describe("templateVariableDiff — both directions at once (§9.4)", () => {
  it("U2: reports the missing and the unused variable together, each sorted ascending", () => {
    expect(
      diffOf({
        subject: "Hi {{firstName}}",
        body: "{{eventName}} and {{seatCount}} are waiting.",
        variables: ["firstName", "seatCount", "lastName"],
        missing: ["eventName"],
        unused: ["lastName"],
      })
    ).toEqual({ missing: ["eventName"], unused: ["lastName"] });
  });

  it("U2: sorts several entries of each direction ascending", () => {
    expect(
      diffOf({
        subject: "{{zeta}} {{alpha}}",
        body: "{{middle}}",
        variables: ["unusedZ", "unusedA"],
        missing: ["alpha", "middle", "zeta"],
        unused: ["unusedA", "unusedZ"],
      })
    ).toEqual({ missing: ["alpha", "middle", "zeta"], unused: ["unusedA", "unusedZ"] });
  });
});
