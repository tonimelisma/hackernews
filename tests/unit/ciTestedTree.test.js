const { execFileSync } = require("child_process");
const path = require("path");

// script/ci-tested-tree decides whether a CI run skips the test jobs because its exact tree
// already passed `CI gate`. Its shell test covers the decision (self-test) and the whole script
// against a stand-in gh: a tested tree skips, an untested one runs, a scheduled run always runs.
describe("script/ci-tested-tree", () => {
  // Validates: HN-084
  it("skips only a tree that already passed, and never a scheduled run", () => {
    const test = path.join(__dirname, "..", "ci_tested_tree_test.sh");
    const out = execFileSync("sh", [test], { encoding: "utf8" });
    expect(out).toMatch(/all passed/);
    expect(out).not.toMatch(/FAIL/);
  });
});
