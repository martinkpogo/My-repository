import test from "node:test";
import assert from "node:assert";
import { acceptAiChoices, destinationsFrom, ruleSuggestions } from "./handOffRoute";
import { findUnitManifest } from "../registry";

/** Task Manager hand-off routing (Martin, 2026-12-10): which Hat a task fits. */

const destinations = destinationsFrom(Object.fromEntries(["Marketing", "Business Development", "Sales", "Strategy", "Finance"].map((u) => [u, findUnitManifest(u as never)])));
const hats = (text: string) => ruleSuggestions(text, destinations).map((s) => destinations[s.i]!.hat);

test("Task Manager route: the Hats Workspace can start come from the manifests; paused and Operations Hats are left out", () => {
  const names = destinations.map((d) => `${d.unit}/${d.hat}`);
  assert.ok(names.includes("Marketing/Content Manager") && names.includes("Business Development/Growth & Market Development Manager"));
  assert.ok(names.includes("Sales/Lead Generation Specialist") && !names.includes("Sales/Sales Executive"));
  assert.ok(names.includes("Strategy/Strategy Analyst") && names.includes("Finance/Payments Clerk"));
  assert.ok(!names.some((n) => n.startsWith("Operations/")));
  assert.ok(destinations.every((d) => d.summary.length > 5 && d.summary.length <= 90));
});

test("Task Manager route: the keyword table suggests the Hat the work needs", () => {
  assert.deepStrictEqual(hats("Send 10 outbound messages"), ["Lead Generation Specialist"]);
  assert.deepStrictEqual(hats("Research a partnership with a school network"), ["Partnerships Manager"]);
  assert.deepStrictEqual(hats("Plan the December content calendar and approvals"), ["Content Manager", "Content Strategist"]);
  assert.deepStrictEqual(hats("Write the portfolio case study"), ["Content Strategist"]);
  assert.deepStrictEqual(hats("Launch campaign for the new offer"), ["Campaign & Marketing Communications Manager"]);
  assert.deepStrictEqual(hats("Explore a new market for ENIG"), ["Growth & Market Development Manager"]);
  assert.deepStrictEqual(hats("Diagnose the root cause of the delay"), ["Strategy Analyst"]);
  assert.deepStrictEqual(hats("Price the value at stake for this matter"), ["Value-Based Pricing Assessor"]);
  assert.deepStrictEqual(hats("Deposit paid for the client"), ["Payments Clerk"]);
  assert.deepStrictEqual(hats("Invoice the agency"), [], "Martin's own invoicing is not a client payment: nothing suggested");
  assert.deepStrictEqual(hats("Buy printer paper"), []);
});

test("Task Manager route: an AI choice is used only when it picks 1-3 distinct Hats from the list", () => {
  assert.deepStrictEqual(acceptAiChoices({ choices: [{ n: 2, reason: "fits" }, { n: 1 }] }, 12), [{ i: 1, reason: "fits" }, { i: 0, reason: "fits the task" }]);
  assert.strictEqual(acceptAiChoices({ choices: [{ n: 13 }] }, 12), null, "not on the list");
  assert.strictEqual(acceptAiChoices({ choices: [{ n: 1 }, { n: 1 }] }, 12), null, "a repeat");
  assert.strictEqual(acceptAiChoices({ choices: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }] }, 12), null, "too many");
  assert.strictEqual(acceptAiChoices({ choices: [] }, 12), null);
  assert.strictEqual(acceptAiChoices(null, 12), null);
});
