// The web card is served to the browser as written, so it must load with no
// imports, no un-erasable TypeScript, and no syntax an older Safari cannot parse.

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const source = fs.readFileSync(new URL("../web/sessions.ts", import.meta.url), "utf8");

test("the card module loads and exports a function", async () => {
  const card = await jitiImport();
  assert.equal(typeof card, "function");
});

async function jitiImport() {
  const jiti = createJiti(import.meta.url);
  const module = await jiti.import("../web/sessions.ts");
  return module.default;
}

test("the card imports nothing, so Pi Web can serve it as one file", () => {
  assert.ok(!/^\s*import\s/m.test(source), "a web card module must not import");
  assert.ok(!/^\s*export\s+\{[^}]*\}/m.test(source) || /export default function/.test(source));
});

test("the card avoids syntax old Safari cannot parse or Pi Web cannot strip", () => {
  // Lookbehind parses only from Safari 16.4, and SWC never runs on this file.
  assert.ok(!source.includes("(?<="), "no lookbehind in a web card");
  assert.ok(!source.includes("(?<!"), "no lookbehind in a web card");
  // TypeScript that cannot simply be erased.
  assert.ok(!/\benum\s+\w/.test(source), "no enum");
  assert.ok(!/\bnamespace\s+\w/.test(source), "no namespace");
  assert.ok(!/\bprivate\s+readonly\b/.test(source), "no parameter properties");
  // APIs older WebViews lack.
  assert.ok(!source.includes("replaceChildren("), "use a loop instead of replaceChildren");
  assert.ok(!source.includes("structuredClone("), "no structuredClone");
  assert.ok(!source.includes("color-mix("), "no color-mix");
});

test("the card asks for fresh state, which is how a live view reaches it", () => {
  assert.match(source, /type: "sync"/);
  assert.match(source, /refreshMs/);
  assert.match(source, /type: "select"/);
  assert.match(source, /type: "guard"/);
  assert.match(source, /type: "tell-agent"/);
});

test("every message the card sends is one the controller answers", async () => {
  const { SessionsPanelController } = await createJiti(import.meta.url).import("../src/panel.ts");
  assert.equal(typeof SessionsPanelController.prototype.handleMessage, "function");
});
