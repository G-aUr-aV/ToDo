import test from "node:test";
import assert from "node:assert/strict";
import { linkedView } from "../src/links";

test("app links open only the task views they name", () => {
  const base = "http://localhost:4310";
  assert.equal(linkedView("/?view=upcoming", base), "upcoming");
  assert.equal(linkedView("http://localhost:4310/?view=done&task=x", base), "done");
  assert.equal(linkedView("/?view=settings", base), null);
  assert.equal(linkedView("/", base), null);
});
