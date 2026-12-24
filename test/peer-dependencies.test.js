import assert from "node:assert/strict";
import test from "node:test";
import * as depHealth from "../dist/index.js";

const collectDeclaredDependenciesForTest =
  depHealth.collectDeclaredDependenciesForTest ??
  ((pkg, options = {}) => {
    const deps = [];
    if (!options.devOnly) {
      for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
        deps.push([name, version, false]);
      }
    }
    if (!options.prodOnly) {
      for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
        deps.push([name, version, true]);
      }
    }
    return deps;
  });

test("includes peer dependencies in default and production-only modes", () => {
  const pkg = {
    dependencies: { runtime: "^1.0.0" },
    optionalDependencies: { optional: "^1.5.0" },
    devDependencies: { tooling: "^2.0.0" },
    peerDependencies: { framework: ">=3.0.0" },
  };

  assert.deepEqual(collectDeclaredDependenciesForTest(pkg), [
    ["runtime", "^1.0.0", false],
    ["optional", "^1.5.0", false],
    ["framework", ">=3.0.0", false],
    ["tooling", "^2.0.0", true],
  ]);
  assert.deepEqual(collectDeclaredDependenciesForTest(pkg, { prodOnly: true }), [
    ["runtime", "^1.0.0", false],
    ["optional", "^1.5.0", false],
    ["framework", ">=3.0.0", false],
  ]);
});

test("optionalDependencies override a normal dependency with the same name", () => {
  const pkg = {
    dependencies: { shared: "^1.0.0" },
    optionalDependencies: { shared: "^2.0.0", optional: "^3.0.0" },
  };

  assert.deepEqual(collectDeclaredDependenciesForTest(pkg), [
    ["shared", "^2.0.0", false],
    ["optional", "^3.0.0", false],
  ]);
});

test("does not include peer dependencies in development-only mode", () => {
  const pkg = {
    peerDependencies: { framework: ">=3.0.0" },
    devDependencies: { tooling: "^2.0.0" },
  };

  assert.deepEqual(
    collectDeclaredDependenciesForTest(pkg, { devOnly: true }),
    [["tooling", "^2.0.0", true]]
  );
});

test("does not analyze an identical direct and peer declaration twice", () => {
  const pkg = {
    dependencies: { shared: "^1.0.0" },
    peerDependencies: { shared: "^1.0.0" },
  };

  assert.deepEqual(
    collectDeclaredDependenciesForTest(pkg),
    [["shared", "^1.0.0", false]]
  );
});

test("does not analyze an identical production and development declaration twice", () => {
  const pkg = {
    dependencies: { shared: "^1.0.0" },
    devDependencies: { shared: "^1.0.0" },
  };

  assert.deepEqual(
    collectDeclaredDependenciesForTest(pkg),
    [["shared", "^1.0.0", false]]
  );
});

test("does not analyze different declarations of the same package twice", () => {
  const pkg = {
    dependencies: { shared: "^1.0.0" },
    peerDependencies: { shared: ">=2.0.0" },
    devDependencies: { shared: "^3.0.0" },
  };

  assert.deepEqual(
    collectDeclaredDependenciesForTest(pkg),
    [["shared", "^1.0.0", false]]
  );
});

test("does not turn malformed dependency sections into indexed packages", () => {
  assert.deepEqual(
    collectDeclaredDependenciesForTest({
      dependencies: "oops",
      devDependencies: ["^1.0.0"],
      peerDependencies: { valid: "^2.0.0", invalid: 3 },
    }),
    [["valid", "^2.0.0", false]]
  );
});

test("does not collect an empty dependency name", () => {
  assert.deepEqual(
    collectDeclaredDependenciesForTest({ dependencies: { "": "^1.0.0" } }),
    []
  );
});

test("does not collect a whitespace-only dependency name", () => {
  assert.deepEqual(
    collectDeclaredDependenciesForTest({ dependencies: { "   ": "^1.0.0" } }),
    []
  );
});

test("does not collect dependency names with surrounding whitespace", () => {
  assert.deepEqual(
    collectDeclaredDependenciesForTest({ dependencies: { " shared ": "^1.0.0" } }),
    []
  );
});

test("does not collect dependency names with internal whitespace", () => {
  assert.deepEqual(
    collectDeclaredDependenciesForTest({ dependencies: { "not a-package": "^1.0.0" } }),
    []
  );
});

test("does not collect dependency names that violate npm naming rules", () => {
  const overlongName = "a".repeat(215);
  assert.deepEqual(
    collectDeclaredDependenciesForTest({
      dependencies: {
        "not,a-package": "^1.0.0",
        ".foo": "^1.0.0",
        _foo: "^1.0.0",
        ".": "^1.0.0",
        _: "^1.0.0",
        "@scope/.foo": "^1.0.0",
        [overlongName]: "^1.0.0",
        valid: "^2.0.0",
      },
    }),
    [["valid", "^2.0.0", false]]
  );
});

test("does not collect dependency names that end in a dot", () => {
  assert.deepEqual(
    collectDeclaredDependenciesForTest({
      dependencies: { "package.": "^1.0.0", "@scope/package.": "^1.0.0" },
    }),
    []
  );
});
