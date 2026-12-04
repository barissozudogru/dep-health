import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import test from "node:test";
import { analyze } from "../dist/index.js";
import { parsePublishedDateForTest } from "../dist/index.js";

test("rejects publish timestamps with an out-of-range hour", () => {
  assert.equal(parsePublishedDateForTest("2024-01-01T24:00:00Z"), null);
  assert.equal(
    parsePublishedDateForTest("2024-01-01T23:59:59Z")?.toISOString(),
    "2024-01-01T23:59:59.000Z"
  );
});

test("rejects an empty analysis directory instead of reading the current directory", async () => {
  await assert.rejects(
    analyze(""),
    (error) =>
      error instanceof Error &&
      error.message === "analysis directory must be a non-empty string"
  );
});

test("rejects null analysis options with a useful validation error", async () => {
  await assert.rejects(
    analyze(process.cwd(), null),
    (error) =>
      error instanceof Error &&
      error.message === "analysis options must be an object"
  );
});

test("rejects non-boolean dependency filters instead of treating truthy values as enabled", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), "{}");

    await assert.rejects(
      analyze(dir, { prodOnly: "false" }),
      (error) =>
        error instanceof Error &&
        error.message === "prodOnly and devOnly options must be booleans"
    );

    await assert.rejects(
      analyze(dir, { devOnly: "false" }),
      (error) =>
        error instanceof Error &&
        error.message === "prodOnly and devOnly options must be booleans"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a non-function progress callback with a useful validation error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { express: "4.0.0" } })
    );

    await assert.rejects(
      analyze(dir, { onProgress: true }),
      (error) =>
        error instanceof Error &&
        error.message === "onProgress option must be a function"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a non-object package.json with a useful validation error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), "null");

    await assert.rejects(
      analyze(dir),
      (error) =>
        error instanceof Error &&
        error.message ===
          `package.json at ${path.join(dir, "package.json")} must contain a JSON object`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps package metadata strings when package.json has invalid metadata types", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: 42, version: 7 })
    );

    const result = await analyze(dir);
    assert.equal(result.packageName, path.basename(dir));
    assert.equal(result.packageVersion, "0.0.0");
    assert.equal(typeof result.packageName, "string");
    assert.equal(typeof result.packageVersion, "string");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uses safe metadata fallbacks for empty package metadata strings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "", version: "   " })
    );

    const result = await analyze(dir);
    assert.equal(result.packageName, path.basename(dir));
    assert.equal(result.packageVersion, "0.0.0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects conflicting dependency filters instead of analyzing nothing", async () => {
  await assert.rejects(
    analyze(process.cwd(), { prodOnly: true, devOnly: true }),
    (error) =>
      error instanceof Error &&
      error.message === "prodOnly and devOnly cannot be used together"
  );
});

test("skips non-semver dependency specifiers without network access", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  const originalGet = https.get;
  let networkCalls = 0;
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { express: "github:expressjs/express" } })
    );
    https.get = (...args) => {
      networkCalls += 1;
      return originalGet(...args);
    };

    const result = await analyze(dir);
    assert.deepEqual(result.skippedDependencies, ["express"]);
    assert.equal(result.dependencies.length, 0);
    assert.equal(networkCalls, 0);
  } finally {
    https.get = originalGet;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("does not use packument modified time as the release publish time", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  const originalGet = https.get;
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ dependencies: { demo: "1.0.0" } })
  );

  https.get = (url, options, callback) => {
    const request = new (class extends EventEmitter {})();
    queueMicrotask(() => {
      const response = new (class extends EventEmitter {})();
      response.statusCode = 200;
      response.headers = {};
      response.resume = () => {};
      callback(response);
      const body = String(url).includes("downloads")
        ? { downloads: 1000, start: "2026-01-01", end: "2026-01-07", package: "demo" }
        : {
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": {} },
            time: { modified: "2026-01-01T00:00:00.000Z" },
          };
      queueMicrotask(() => {
        response.emit("data", Buffer.from(JSON.stringify(body)));
        response.emit("end");
      });
    });
    return request;
  };

  try {
    const result = await analyze(dir);
    assert.equal(result.dependencies[0].lastPublished, null);
    assert.equal(result.dependencies[0].breakdown.recency, 1);
  } finally {
    https.get = originalGet;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ignores malformed type metadata in the analyzed popularity signal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-health-package-json-"));
  const originalGet = https.get;
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ dependencies: { demo: "1.0.0" } })
  );

  https.get = (url, options, callback) => {
    const request = new EventEmitter();
    queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      response.resume = () => {};
      callback(response);

      const body = String(url).includes("downloads")
        ? { downloads: 1000, start: "2026-01-01", end: "2026-01-07", package: "demo" }
        : {
            "dist-tags": { latest: "1.0.0" },
            versions: { "1.0.0": { types: true, typings: {} } },
            time: { "1.0.0": "2026-01-01T00:00:00.000Z" },
          };
      queueMicrotask(() => {
        response.emit("data", Buffer.from(JSON.stringify(body)));
        response.emit("end");
      });
    });
    return request;
  };

  try {
    const result = await analyze(dir);
    assert.equal(result.dependencies[0].hasTypes, false);
    assert.equal(result.dependencies[0].breakdown.popularity, 3);
  } finally {
    https.get = originalGet;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
