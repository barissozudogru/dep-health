import { test } from "node:test";
import assert from "node:assert/strict";
import {
  stripVersionRangeForTest,
  computeVersionDeltaForTest,
} from "../dist/index.js";

/**
 * Version range specifiers like ">= 3.0.0" include a space after the comparison
 * operator. When stripVersionRange removed the leading operator characters but
 * did not trim whitespace before splitting on spaces, the first split token
 * was an empty string. The empty string failed version parsing, causing
 * computeVersionDelta to fall back to zero versions behind and falsely giving
 * outdated dependencies a perfect freshness score.
 */

test("strips comparison operators with spaces without producing an empty version string", () => {
  assert.equal(stripVersionRangeForTest(">= 3.0.0"), "3.0.0");
  assert.equal(stripVersionRangeForTest(">=3.0.0"), "3.0.0");
  assert.equal(stripVersionRangeForTest("^1.2.3"), "1.2.3");
  assert.equal(stripVersionRangeForTest("~0.1.0"), "0.1.0");
  assert.equal(stripVersionRangeForTest("= 2.0.0"), "2.0.0");
  assert.equal(stripVersionRangeForTest("<= 4.5.6"), "4.5.6");
  assert.equal(stripVersionRangeForTest("< 2.0.0"), "2.0.0");
  assert.equal(stripVersionRangeForTest("> 1.0.0"), "1.0.0");
});

test("accepts leading whitespace before a version range operator", () => {
  const installed = stripVersionRangeForTest("  ^1.2.3  ");
  assert.equal(installed, "1.2.3");
  assert.deepEqual(computeVersionDeltaForTest(installed, "2.0.0"), {
    major: 1,
    minor: 0,
    patch: 0,
  });
});

test("handles space-separated range bounds by selecting the first version", () => {
  assert.equal(stripVersionRangeForTest(">= 1.2.3 < 2.0.0"), "1.2.3");
  assert.equal(stripVersionRangeForTest(">=1.2.3 <2.0.0"), "1.2.3");
});

test("normalizes npm wildcard range bounds to their lower version", () => {
  assert.equal(stripVersionRangeForTest("*"), "0.0.0");
  assert.equal(stripVersionRangeForTest("x"), "0.0.0");
  assert.equal(stripVersionRangeForTest("X"), "0.0.0");
  assert.deepEqual(computeVersionDeltaForTest(stripVersionRangeForTest("*"), "1.0.0"), {
    major: 1,
    minor: 0,
    patch: 0,
  });
  assert.equal(stripVersionRangeForTest("1.2.x"), "1.2.0");
  assert.equal(stripVersionRangeForTest("v1.2.x"), "1.2.0");
  assert.equal(stripVersionRangeForTest("V1.2.x"), "1.2.0");
  assert.equal(stripVersionRangeForTest("v1.x"), "1.0.0");
  assert.deepEqual(computeVersionDeltaForTest(stripVersionRangeForTest("1.x"), "2.0.0"), {
    major: 1,
    minor: 0,
    patch: 0,
  });
});

test("handles OR-separated range bounds without spaces", () => {
  assert.equal(stripVersionRangeForTest(">=1.2.3||<2.0.0"), "1.2.3");
  assert.deepEqual(
    computeVersionDeltaForTest(
      stripVersionRangeForTest(">=1.2.3||<2.0.0"),
      "2.0.0"
    ),
    { major: 1, minor: 0, patch: 0 }
  );
});

test("skips an empty bound before an OR-separated range", () => {
  const installed = stripVersionRangeForTest("|| >= 1.2.3");
  assert.equal(installed, "1.2.3");
  assert.deepEqual(computeVersionDeltaForTest(installed, "2.0.0"), {
    major: 1,
    minor: 0,
    patch: 0,
  });
});

test("treats a non-string dependency specifier as unparseable", () => {
  assert.equal(stripVersionRangeForTest(null), "");
});

test("does not turn malformed operator prefixes into valid versions", () => {
  for (const specifier of ["^^1.2.3", "*1.2.3", "^~1.2.3", "=>1.2.3"]) {
    assert.equal(
      computeVersionDeltaForTest(
        stripVersionRangeForTest(specifier),
        "2.0.0"
      ),
      null,
      specifier
    );
  }
});

test("returns null delta when version strings cannot be parsed into semver triples", () => {
  assert.equal(computeVersionDeltaForTest("github:expressjs/express", "4.18.2"), null);
  assert.equal(computeVersionDeltaForTest("github:owner/package#1.2.3", "2.0.0"), null);
  assert.equal(computeVersionDeltaForTest("workspace:*", "1.0.0"), null);
  assert.equal(computeVersionDeltaForTest("1.2.3.4", "2.0.0"), null);
  assert.equal(computeVersionDeltaForTest("1.2-beta", "2.0.0"), null);
  assert.equal(computeVersionDeltaForTest("1+build", "2.0.0"), null);
  assert.equal(computeVersionDeltaForTest("", "1.0.0"), null);
  assert.equal(computeVersionDeltaForTest("1.0.0", "invalid"), null);
  assert.equal(computeVersionDeltaForTest("01.2.3", "2.0.0"), null);
  assert.equal(computeVersionDeltaForTest("1.02.3", "2.0.0"), null);
  assert.equal(computeVersionDeltaForTest("1.2.03", "2.0.0"), null);
  // Number cannot represent adjacent integer components above 2^53. Reject
  // them instead of rounding distinct versions to the same value.
  assert.equal(
    computeVersionDeltaForTest(
      "9007199254740992.0.0",
      "9007199254740993.0.0"
    ),
    null
  );
});

test("computes version delta for valid semver versions", () => {
  assert.deepEqual(computeVersionDeltaForTest("1.0.0", "2.0.0"), { major: 1, minor: 0, patch: 0 });
  assert.deepEqual(computeVersionDeltaForTest("1.1.0", "1.3.0"), { major: 0, minor: 2, patch: 0 });
  assert.deepEqual(computeVersionDeltaForTest("1.1.1", "1.1.5"), { major: 0, minor: 0, patch: 4 });
  assert.deepEqual(computeVersionDeltaForTest("2.0.0", "1.0.0"), { major: 0, minor: 0, patch: 0 });
});

test("keeps patch lag when the latest version also moved to a newer minor", () => {
  assert.deepEqual(computeVersionDeltaForTest("1.2.3", "1.3.5"), {
    major: 0,
    minor: 1,
    patch: 2,
  });
  assert.deepEqual(computeVersionDeltaForTest("1.2.9", "1.3.5"), {
    major: 0,
    minor: 1,
    patch: 0,
  });
});

test("counts a stable release as newer than its prerelease", () => {
  assert.deepEqual(
    computeVersionDeltaForTest("1.0.0-beta.1", "1.0.0"),
    { major: 0, minor: 0, patch: 1 }
  );
});

test("counts a newer prerelease of the same version", () => {
  assert.deepEqual(
    computeVersionDeltaForTest("1.0.0-beta.1", "1.0.0-beta.2"),
    { major: 0, minor: 0, patch: 1 }
  );
});
