import test from "node:test";
import assert from "node:assert/strict";
import { hourInZone, skyAt } from "../src/sky";

test("the sky blends between the two nearest frames and holds at midnight", () => {
  assert.equal(skyAt(13, "light").sun, "#4aa8ff");
  // 15:15 is halfway from midday blue to golden-hour orange.
  assert.equal(skyAt(15.25, "light").sun, "#a5a39e");
  assert.equal(skyAt(24, "dark").sun, skyAt(0, "dark").sun);
  assert.equal(skyAt(3, "light")["sun-x"], "15%");
  assert.equal(skyAt(20, "light")["sun-x"], "90%");
});

test("the sky's hour follows the workspace timezone", () => {
  const now = new Date("2026-12-01T13:30:00Z");
  assert.equal(hourInZone(now, "Asia/Kolkata"), 19);
  assert.equal(hourInZone(now, "UTC"), 13.5);
});
