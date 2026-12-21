import { test } from "node:test";
import assert from "node:assert/strict";
import { extractItems } from "../src/extract.ts";
// @ts-expect-error plain JS module served to the browser
import { convertText } from "../public/units.js";

const RECIPE = `# Duck

## Ingredients

**Duck**
- 1 duck breast, about 230 g
- Salt

**Sauce**
- About 100 ml cream

**Equipment:** 28 cm stainless pan, a press (or a light pan), probe thermometer.

## Method

1. Score the duck.
`;

test("ingredients, groups and inline equipment come out of a recipe", () => {
  const { ingredients, tools } = extractItems(RECIPE);
  assert.deepEqual(ingredients, [
    { text: "1 duck breast, about 230 g", group: "Duck" },
    { text: "Salt", group: "Duck" },
    { text: "About 100 ml cream", group: "Sauce" },
  ]);
  assert.deepEqual(tools.map((t) => t.text), ["28 cm stainless pan", "A press (or a light pan)", "Probe thermometer"]);
});

test("a Tools section is read as tools, method steps are ignored", () => {
  const { ingredients, tools } = extractItems("## Tools\n\n- Dry non-stick pan\n\n## Method\n1. Heat");
  assert.equal(ingredients.length, 0);
  assert.deepEqual(tools, [{ text: "Dry non-stick pan" }]);
});

test("units convert both ways and leave other text alone", () => {
  assert.equal(convertText("~40 g butter, 3-4 sprigs", "imperial"), "~1⅓ oz butter, 3-4 sprigs");
  assert.equal(convertText("120 °C fan, pull at 115 °F", "metric"), "120 °C fan, pull at 46 °C");
  assert.equal(convertText("120 °C fan, pull at 115 °F", "imperial"), "250 °F fan, pull at 115 °F");
  assert.equal(convertText("160-175 ml water", "imperial"), "⅔-¾ cup water");
  assert.equal(convertText("2 lb chuck, 1 inch thick", "metric"), "905 g chuck, 2.5 cm thick");
  assert.equal(convertText("dial 9, 2 tsp salt, 3-4 min", "imperial"), "dial 9, 2 tsp salt, 3-4 min");
});
