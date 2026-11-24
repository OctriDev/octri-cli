import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { changelogSummary } from "./docs.js";

describe("octri docs changelog summary", () => {
  it("says the counts the API returns, skipping zeros", () => {
    assert.equal(changelogSummary({ added: 1, removed: 0, changed: 2, totalBreaking: 0 }), "1 added, 2 changed");
  });

  it("prints a summary string as it is, and nothing for none", () => {
    assert.equal(changelogSummary("Two endpoints added."), "Two endpoints added.");
    assert.equal(changelogSummary(undefined), "");
    assert.equal(changelogSummary({ added: 0, removed: 0, changed: 0 }), "");
  });
});
