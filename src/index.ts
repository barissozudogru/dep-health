import https from "node:https";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {
  PackageJson,
  RegistryPackage,
  VersionData,
  DependencyHealth,
  ScoreBreakdown,
  VersionDelta,
  AnalysisResult,
  DownloadsResponse,
} from "./types.js";

const REGISTRY_BASE = "https://registry.npmjs.org";
const DOWNLOADS_BASE = "https://api.npmjs.org/downloads/point/last-week";
const CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

function parseRetryAfter(value: string | string[] | undefined): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    const milliseconds = seconds * 1000;
    return Number.isFinite(milliseconds) && milliseconds <= MAX_TIMER_DELAY_MS && seconds >= 0 && !Object.is(seconds, -0)
      ? milliseconds
      : null;
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return null;
  const httpDatePattern = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/;
  if (!httpDatePattern.test(trimmed)) return null;
  // RFC 9110 requires asctime() HTTP-dates to be interpreted as GMT, whereas Date.parse uses local time without a timezone suffix.
  const timestamp = Date.parse(trimmed.endsWith(" GMT") ? trimmed : `${trimmed} GMT`);
  if (Number.isNaN(timestamp)) return null;
  const milliseconds = Math.max(0, timestamp - Date.now());
  return milliseconds <= MAX_TIMER_DELAY_MS ? milliseconds : null;
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

function fetchJson<T>(url: string, redirectCount = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      reject(new Error(`TOO_MANY_REDIRECTS:${url}`));
      return;
    }
    const mod = url.startsWith("https://") ? https : http;
    const req = mod.get(url, { timeout: REQUEST_TIMEOUT_MS }, (res) => {
      if (isRedirectStatus(res.statusCode ?? 0)) {
        const location = res.headers.location;
        res.resume();
        if (!location) {
          reject(new Error(`REDIRECT_NO_LOCATION:${url}`));
          return;
        }
        let redirectedUrl: string;
        try {
          redirectedUrl = new URL(location, url).toString();
        } catch {
          reject(new Error(`REDIRECT_INVALID_LOCATION:${url}`));
          return;
        }
        resolve(fetchJson<T>(redirectedUrl, redirectCount + 1));
        return;
      }
      if (res.statusCode === 404) {
        reject(new Error(`NOT_FOUND:${url}`));
        res.resume();
        return;
      }
      if (isRetryableStatus(res.statusCode ?? 0)) {
        const retryAfterMs = parseRetryAfter(res.headers["retry-after"]);
        res.resume();
        reject(
          Object.assign(new Error(`HTTP_${res.statusCode}:${url}`), {
            retryable: true,
            retryAfterMs,
          })
        );
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP_${res.statusCode}:${url}`));
        res.resume();
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
        } catch (e) {
          reject(new Error(`PARSE_ERROR:${url}`));
        }
      });
      res.on("error", reject);
    });
    req.on("timeout", () => {
      req.destroy(
        Object.assign(new Error(`TIMEOUT:${url}`), { retryable: true })
      );
    });
    req.on("error", reject);
  });
}

function parseVersion(version: string): [number, number, number] | null {
  const cleaned = version.replace(/^v(?=\d)/i, "");
  const match = cleaned.match(
    /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?=[+-]|$)/
  );
  if (!match) return null;
  const suffix = cleaned.slice(match[0].length);
  // Semver prerelease and build metadata require a complete x.y.z version.
  // Partial ranges such as "1.2" remain valid without a suffix, but values
  // like "1.2-beta" are not valid versions and must not be scored.
  if (suffix && match[3] === undefined) return null;
  const suffixMatch = suffix.match(
    /^(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?|\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/
  );
  if (suffix && !suffixMatch) return null;
  const prerelease = suffixMatch?.[1] ?? "";
  if (
    prerelease &&
    prerelease.split(".").some(
      (identifier) =>
        /^\d+$/.test(identifier) && !/^(0|[1-9]\d*)$/.test(identifier)
    )
  ) {
    return null;
  }
  const triple = [
    Number(match[1]),
    Number(match[2] ?? "0"),
    Number(match[3] ?? "0"),
  ] as [number, number, number];
  // Version arithmetic must not silently round components beyond JavaScript's
  // integer precision. Treat those values as unparseable rather than scoring
  // distinct versions as equal.
  if (triple.some((component) => !Number.isSafeInteger(component))) return null;
  return triple;
}

function isPrerelease(version: string): boolean {
  const cleaned = version.replace(/^v(?=\d)/i, "");
  return /^\d+\.\d+\.\d+-/.test(cleaned);
}

function computeVersionDelta(
  installed: string,
  latest: string
): VersionDelta | null {
  const iv = parseVersion(installed);
  const lv = parseVersion(latest);
  if (!iv || !lv) return null;

  const [iMaj, iMin, iPat] = iv;
  const [lMaj, lMin, lPat] = lv;

  if (lMaj > iMaj) return { major: lMaj - iMaj, minor: 0, patch: 0 };
  if (lMaj === iMaj && lMin > iMin) {
    return {
      major: 0,
      minor: lMin - iMin,
      patch: Math.max(0, lPat - iPat),
    };
  }
  if (lMaj === iMaj && lMin === iMin && lPat > iPat) return { major: 0, minor: 0, patch: lPat - iPat };
  if (
    lMaj === iMaj &&
    lMin === iMin &&
    lPat === iPat &&
    comparePublishedVersions(installed, latest) < 0
  ) {
    return { major: 0, minor: 0, patch: 1 };
  }
  return { major: 0, minor: 0, patch: 0 };
}

function compareVersionTriples(
  a: [number, number, number],
  b: [number, number, number]
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function comparePublishedVersions(a: string, b: string): number {
  const aMatch = a.replace(/^[^0-9]*/, "").match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  const bMatch = b.replace(/^[^0-9]*/, "").match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!aMatch || !bMatch) return 0;

  const triples = compareVersionTriples(
    [Number(aMatch[1]), Number(aMatch[2]), Number(aMatch[3])],
    [Number(bMatch[1]), Number(bMatch[2]), Number(bMatch[3])]
  );
  if (triples !== 0) return triples;

  const aPre = aMatch[4]?.split(".") ?? [];
  const bPre = bMatch[4]?.split(".") ?? [];
  if (aPre.length === 0 || bPre.length === 0) {
    // Build metadata is excluded from semver precedence. Two stable versions
    // with different build metadata therefore compare equal.
    if (aPre.length === 0 && bPre.length === 0) return 0;
    return aPre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.min(aPre.length, bPre.length); i++) {
    const aIdentifier = aPre[i];
    const bIdentifier = bPre[i];
    if (aIdentifier === bIdentifier) continue;
    const aNumeric = /^\d+$/.test(aIdentifier);
    const bNumeric = /^\d+$/.test(bIdentifier);
    if (aNumeric && bNumeric) {
      const aNormalized = aIdentifier.replace(/^0+/, "") || "0";
      const bNormalized = bIdentifier.replace(/^0+/, "") || "0";
      if (aNormalized.length !== bNormalized.length) {
        return aNormalized.length - bNormalized.length;
      }
      return aNormalized < bNormalized ? -1 : 1;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aIdentifier < bIdentifier ? -1 : 1;
  }
  return aPre.length - bPre.length;
}

function isCompleteVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:[+-]|$)/.test(version) && parseVersion(version) !== null;
}

function compareFallbackTieBreakers(a: string, b: string): number {
  const aHasBuildMetadata = a.includes("+");
  const bHasBuildMetadata = b.includes("+");
  if (aHasBuildMetadata !== bHasBuildMetadata) {
    return aHasBuildMetadata ? -1 : 1;
  }
  return a < b ? 1 : a > b ? -1 : 0;
}

function hasTypes(versionData: VersionData, name: string): boolean {
  const hasTypePath = (value: unknown): boolean =>
    typeof value === "string" && value.trim().length > 0;
  return (
    hasTypePath(versionData.types) ||
    hasTypePath(versionData.typings) ||
    name.startsWith("@types/")
  );
}

/**
 * The version the installed one is compared against, and the one whose data
 * decides deprecation and publish time.
 *
 * Fully unpublished or security-held packages can serve a packument with no
 * latest dist-tag. The old fallback to "0.0.0" then matched no published
 * version, so those packages read as not deprecated and zero versions behind
 * and scored perfectly on both signals: the least maintainable packages got
 * the best scores. The highest published version carries the same meaning
 * when the tag is gone. A release also outranks a prerelease of the same
 * version, which is how semver and the registry's own latest tag treat them.
 */
function resolveLatestVersion(registry: RegistryPackage): string | null {
  const tagged = registry["dist-tags"]?.latest;
  if (
    typeof tagged === "string" &&
    registry.versions?.[tagged] &&
    isCompleteVersion(tagged)
  ) {
    return tagged;
  }

  let latest: string | null = null;
  for (const version of Object.keys(registry.versions ?? {})) {
    if (!isCompleteVersion(version)) continue;
    const cmp = latest ? comparePublishedVersions(version, latest) : 1;
    if (
      cmp > 0 ||
      (cmp === 0 && latest !== null && compareFallbackTieBreakers(version, latest) > 0)
    ) {
      latest = version;
    }
  }
  return latest;
}

function scoreFreshness(delta: VersionDelta): number {
  // 30% weight - raw score 0-10
  const raw = 10 - delta.major * 3 - delta.minor * 1 - delta.patch * 0.5;
  return Math.max(0, Math.min(10, raw));
}

function scoreRecency(lastPublished: Date | null, now = new Date()): number {
  // 30% weight - raw score 0-10
  if (!lastPublished || lastPublished.getTime() > now.getTime()) return 1;

  function monthsBefore(months: number): Date {
    const threshold = new Date(now);
    const originalDay = threshold.getDate();
    threshold.setDate(1);
    threshold.setMonth(threshold.getMonth() - months);
    const lastDay = new Date(
      threshold.getFullYear(),
      threshold.getMonth() + 1,
      0
    ).getDate();
    threshold.setDate(Math.min(originalDay, lastDay));
    return threshold;
  }

  // The documented cutoffs are calendar months. Fixed 30-day periods misclassify
  // recent releases whenever the months between the dates contain 31 days.
  if (lastPublished > monthsBefore(6)) return 10;
  if (lastPublished > monthsBefore(12)) return 7;
  if (lastPublished > monthsBefore(24)) return 4;
  return 1;
}

export function formatAgeForTest(date: Date | null): string {
  let timestamp: number;
  try {
    timestamp = Date.prototype.getTime.call(date);
  } catch {
    return "unknown";
  }
  if (Number.isNaN(timestamp)) return "unknown";
  const ms = Date.now() - timestamp;
  if (ms < 0) return "in the future";
  const days = Math.floor(ms / (1000 * 60 * 60 * 24));
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 24) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

function parsePublishedDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const calendarDate = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[Tt ]|$)/);
  if (!calendarDate) return null;
  const hasTime = calendarDate[0].length > 10;
  if (hasTime) {
    const time = value.match(/^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]+)?)?/);
    if (!time || Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3] ?? 0) > 59) return null;
    const timezone = value.match(/(?:Z|([+-])(\d{2}):?(\d{2}))$/i);
    if (!timezone) return null;
    if (timezone[2] !== undefined &&
      (Number(timezone[2]) > 23 || Number(timezone[3]) > 59)) {
      return null;
    }
  }
  if (calendarDate) {
    const year = Number(calendarDate[1]);
    const month = Number(calendarDate[2]);
    const day = Number(calendarDate[3]);
    const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function scoreDeprecation(deprecated: boolean): number {
  // 20% weight - 0 or 10
  return deprecated ? 0 : 10;
}

function scorePopularity(
  hasTypes: boolean,
  weeklyDownloads: number | null
): number | null {
  // 20% weight - raw score 0-10, or null when the download count is unknown.
  // Scoring an unknown count as zero would mark popular packages unpopular.
  if (
    weeklyDownloads === null ||
    !Number.isFinite(weeklyDownloads) ||
    weeklyDownloads < 0
  ) {
    return null;
  }
  let score = 0;
  if (hasTypes) score += 2;
  // Tiered download score
  if (weeklyDownloads >= 1_000_000) score += 8;
  else if (weeklyDownloads >= 100_000) score += 7;
  else if (weeklyDownloads >= 10_000) score += 5;
  else if (weeklyDownloads >= 1_000) score += 3;
  else if (weeklyDownloads >= 100) score += 1;
  return Math.min(10, score);
}

/**
 * Weighted average over the signals that are actually available.
 *
 * When popularity is unknown its weight is dropped and the remaining weights
 * are renormalised, so a failed lookup lowers confidence rather than the score.
 */
function computeScore(breakdown: Omit<ScoreBreakdown, "total">): ScoreBreakdown {
  const parts: Array<{ value: number; weight: number }> = [
    { value: breakdown.freshness, weight: 0.3 },
    { value: breakdown.recency, weight: 0.3 },
    { value: breakdown.deprecation, weight: 0.2 },
  ];
  if (breakdown.popularity !== null) {
    parts.push({ value: breakdown.popularity, weight: 0.2 });
  }

  const totalWeight = parts.reduce((sum, p) => sum + p.weight, 0);
  const weighted = parts.reduce((sum, p) => sum + p.value * p.weight, 0);
  const total = weighted / totalWeight;

  return { ...breakdown, total: Math.round(total * 10) / 10 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * fetchJson with backoff for rate limits and transient server errors.
 *
 * The downloads API starts returning 429 after a handful of rapid requests.
 * Without this, a rate limit surfaced as a failed lookup, which was then scored
 * as zero popularity, so the same project scored differently on consecutive
 * runs and a --min-score gate in CI failed at random.
 */
async function fetchJsonWithRetry<T>(url: string, attempts = 4): Promise<T> {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a positive integer");
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fetchJson<T>(url);
    } catch (err) {
      lastErr = err;
      const retryable = (err as { retryable?: boolean }).retryable === true;
      if (!retryable || attempt === attempts - 1) throw err;
      const hinted = (err as { retryAfterMs?: number | null }).retryAfterMs;
      const backoff = hinted ?? Math.min(4000, 400 * 2 ** attempt);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

/**
 * Weekly downloads for many packages at once.
 *
 * The npm downloads API accepts a comma-separated list, which turns one request
 * per dependency into one request per batch and keeps the whole lookup under
 * the rate limit. Scoped packages are rejected by bulk lookups, so those are
 * still fetched individually.
 *
 * A null value means the count is unknown, which is different from zero and is
 * scored differently.
 */
const BULK_BATCH_SIZE = 100;
const MAX_PACKAGE_NAME_LENGTH = 214;
const MAX_DOWNLOADS_URL_LENGTH = 7_000;

function splitDownloadBatches(names: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = `${DOWNLOADS_BASE}/`.length;

  for (const name of names) {
    const encodedLength = encodeURIComponent(name).length;
    const separatorLength = batch.length === 0 ? 0 : 1;
    if (
      batch.length >= BULK_BATCH_SIZE ||
      (batch.length > 0 && length + separatorLength + encodedLength > MAX_DOWNLOADS_URL_LENGTH)
    ) {
      batches.push(batch);
      batch = [];
      length = `${DOWNLOADS_BASE}/`.length;
    }
    batch.push(name);
    length += (batch.length === 1 ? 0 : 1) + encodedLength;
  }

  if (batch.length > 0) batches.push(batch);
  return batches;
}

function isSinglePackageResponse(
  data: DownloadsResponse | Record<string, DownloadsResponse | null>
): data is DownloadsResponse {
  // In the keyed bulk shape a "downloads" key would hold a package entry,
  // never a number, so a numeric downloads field identifies the bare object.
  return (
    data !== null &&
    typeof data === "object" &&
    typeof data.downloads === "number"
  );
}

function parseDownloadCount(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
    ? value
    : null;
}

function isScopedPackageName(name: string): boolean {
  // Keep the legacy npm characters accepted here, including uppercase, `-`,
  // and `~`, while rejecting characters that cannot be part of a URL-safe name.
  return /^@[A-Za-z0-9._~-]+\/[A-Za-z0-9._~-]+$/.test(name);
}

function isValidPackageName(name: string): boolean {
  if (
    name.length === 0 ||
    name.length > MAX_PACKAGE_NAME_LENGTH ||
    name.endsWith(".")
  ) return false;
  if (name.startsWith("@")) {
    if (!isScopedPackageName(name)) return false;
    const [scope, packageName] = name.slice(1).split("/");
    return !/^[._]/.test(scope) && !/^[._]/.test(packageName);
  }
  return /^[A-Za-z0-9._~-]+$/.test(name) && !/^[._]/.test(name);
}

/**
 * Reads one bulk downloads response into per-name counts.
 *
 * A batch of several names answers with a map keyed by package name, but a
 * batch of one resolves to the single-package endpoint, which answers with a
 * bare downloads object. Reading that shape as a keyed map made data[name]
 * undefined, so the count was recorded as unknown and the popularity signal
 * was dropped. That hit every project with a single unscoped dependency, plus
 * the trailing dependency of larger projects after 100-size slicing. Both
 * shapes are accepted here so the batch size cannot decide whether a count
 * survives.
 */
function parseDownloadsBatch(
  data: DownloadsResponse | Record<string, DownloadsResponse | null>,
  batch: string[]
): Map<string, number | null> {
  const keyed: Record<string, DownloadsResponse | null> =
    batch.length === 1 &&
    isSinglePackageResponse(data) &&
    (data.package === batch[0] ||
      (data.package === undefined && isScopedPackageName(batch[0])))
      ? { [batch[0]]: data }
      : data !== null && typeof data === "object"
        ? (data as Record<string, DownloadsResponse | null>)
        : {};
  const counts = new Map<string, number | null>();
  for (const name of batch) {
    const entry = keyed[name];
    counts.set(name, parseDownloadCount(entry?.downloads));
  }
  return counts;
}

async function fetchWeeklyDownloadsMap(
  names: string[]
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  const scoped = names.filter((n) => n.startsWith("@"));
  const plain = names.filter((n) => !n.startsWith("@"));

  for (const batch of splitDownloadBatches(plain)) {
    try {
      const data = await fetchJsonWithRetry<
        DownloadsResponse | Record<string, DownloadsResponse | null>
      >(`${DOWNLOADS_BASE}/${batch.join(",")}`);
      for (const [name, count] of parseDownloadsBatch(data, batch)) {
        result.set(name, count);
      }
    } catch {
      // Unknown, not zero.
      for (const name of batch) result.set(name, null);
    }
  }

  // Scoped packages one at a time, sequentially, to stay under the rate limit.
  for (const name of scoped) {
    try {
      const data = await fetchJsonWithRetry<DownloadsResponse>(
        `${DOWNLOADS_BASE}/${name}`
      );
      result.set(name, parseDownloadsBatch(data, [name]).get(name) ?? null);
    } catch {
      result.set(name, null);
    }
  }

  return result;
}

function stripVersionRange(version: string): string {
  if (typeof version !== "string") return "";
  const trimmed = version.trim();
  const firstBound = trimmed.split("||").map((part) => part.trim()).find(Boolean) ?? "";
  if (/^[xX*]$/.test(firstBound)) return "0.0.0";
  const operator = firstBound.match(/^(?:\^|~|>=|<=|>|<|=)\s*/)?.[0] ?? "";
  const bound = firstBound.slice(operator.length).trim().split(/\s+/)[0];
  if (!/[xX*]/.test(bound)) return bound;
  const wildcard = bound.match(/^v?(\d+)(?:\.([xX*]|\d+))?(?:\.([xX*]))?$/i);
  if (!wildcard) {
    return bound;
  }
  const minor = wildcard[2] && /^[xX*]$/.test(wildcard[2]) ? "0" : wildcard[2] ?? "0";
  const patch = wildcard[3] && /^[xX*]$/.test(wildcard[3]) ? "0" : wildcard[3] ?? "0";
  return `${wildcard[1]}.${minor}.${patch}`;
}

function isNotFound(message: string): boolean {
  return message.startsWith("NOT_FOUND:");
}

function collectSkippedDependencies(
  deps: Array<[string, string, boolean]>,
  rawResults: Array<DependencyHealth | null>
): string[] {
  return [...new Set(
    deps
      .filter((_, index) => rawResults[index] === null)
      .map(([name]) => name)
  )];
}

async function analyzePackage(
  name: string,
  installedRange: string,
  isDev: boolean,
  weeklyDownloads: number | null
): Promise<DependencyHealth | null> {
  let registry: RegistryPackage;
  try {
    const encoded = name.startsWith("@")
      ? "@" + encodeURIComponent(name.slice(1))
      : encodeURIComponent(name);
    // Retries transient failures before giving up. Without that, a single 429
    // under concurrency would abort the whole run, and the registry does rate
    // limit once enough dependencies are looked up at once.
    registry = await fetchJsonWithRetry<RegistryPackage>(
      `${REGISTRY_BASE}/${encoded}`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    // A 404 means the package is not on the public registry: a local path, a
    // git dependency, or a private package. That is expected, so it is skipped.
    if (isNotFound(message)) {
      return null;
    }

    // Anything else is a real failure. Skipping it would drop the dependency
    // from the analysis and report a score that silently covers fewer packages
    // than the caller thinks.
    throw new Error(
      `Registry lookup failed for "${name}": ${message}. ` +
        `Scores would cover fewer packages than reported, so the run is stopped.`
    );
  }

  const latestVersion = resolveLatestVersion(registry);
  if (!latestVersion) {
    // No dist-tag and no published version leaves nothing to compare against
    // or read metadata from. Any score would be invented, and skipping the
    // dependency would report coverage the run does not have.
    throw new Error(
      `Registry data for "${name}" has no dist-tags and no published versions. ` +
        `Its health cannot be scored, so the run is stopped.`
    );
  }
  const installedVersion = stripVersionRange(installedRange);

  // Last publish time from the registry time object
  // `modified` is packument metadata time, not the selected release's publish
  // time. Falling back to it can make a version with missing release metadata
  // look freshly published.
  const lastPublishStr = registry.time?.[latestVersion] ?? null;
  const lastPublished = parsePublishedDate(lastPublishStr);

  const latestVersionData: VersionData =
    registry.versions?.[latestVersion] ?? {};
  // The registry uses a string, including an empty string, as the deprecation
  // marker. Ignore malformed boolean or null values instead of treating any
  // present property as a deprecation.
  const deprecated = typeof latestVersionData.deprecated === "string";
  const deprecationMessage =
    typeof latestVersionData.deprecated === "string"
      ? latestVersionData.deprecated
      : undefined;

  const hasTypesSignal = hasTypes(latestVersionData, name);

  const versionsBehind = computeVersionDelta(installedVersion, latestVersion);
  if (!versionsBehind) {
    return null;
  }

  const rawBreakdown = {
    freshness: scoreFreshness(versionsBehind),
    recency: scoreRecency(lastPublished),
    deprecation: scoreDeprecation(deprecated),
    popularity: scorePopularity(hasTypesSignal, weeklyDownloads),
  };
  const breakdown = computeScore(rawBreakdown);

  return {
    name,
    installedVersion,
    latestVersion,
    score: breakdown.total,
    breakdown,
    deprecated,
    deprecationMessage,
    lastPublished,
    versionsBehind,
    hasTypes: hasTypesSignal,
    weeklyDownloads,
    isDev,
  };
}

async function runConcurrent<T>(
  items: Array<() => Promise<T>>,
  concurrency: number,
  onComplete?: (completed: number, total: number) => void
): Promise<T[]> {
  const results: T[] = [];
  let index = 0;
  let completed = 0;
  const total = items.length;

  async function worker(): Promise<void> {
    while (index < items.length) {
      const current = index++;
      results[current] = await items[current]();
      completed++;
      onComplete?.(completed, total);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () =>
    worker()
  );
  await Promise.all(workers);
  return results;
}

export interface AnalyzeOptions {
  prodOnly?: boolean;
  devOnly?: boolean;
  onProgress?: (completed: number, total: number) => void;
}

function collectDeclaredDependencies(
  pkg: PackageJson,
  options: Pick<AnalyzeOptions, "prodOnly" | "devOnly"> = {}
): Array<[string, string, boolean]> {
  const { prodOnly = false, devOnly = false } = options;
  const deps: Array<[string, string, boolean]> = [];
  const seen = new Set<string>();

  function add(name: string, version: string, isDev: boolean): void {
    // A package declared in multiple dependency sections is still one package
    // to score. Production declarations are visited first, so they win when
    // ranges differ and the report does not contain duplicate names.
    if (seen.has(name)) return;
    seen.add(name);
    deps.push([name, version, isDev]);
  }

  function entries(value: unknown): Array<[string, string]> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return [];
    }
    return Object.entries(value).filter(
      (entry): entry is [string, string] =>
        entry[0] === entry[0].trim() &&
        entry[0].length > 0 &&
        !/\s/.test(entry[0]) &&
        isValidPackageName(entry[0]) &&
        typeof entry[1] === "string"
    );
  }

  if (!devOnly) {
    const optionalEntries = entries(pkg.optionalDependencies);
    const optionalNames = new Set(optionalEntries.map(([name]) => name));
    for (const [n, v] of entries(pkg.dependencies)) {
      // npm gives optionalDependencies precedence when the same package is
      // listed in both sections, so do not score the overridden declaration.
      if (optionalNames.has(n)) continue;
      add(n, v, false);
    }
    for (const [n, v] of optionalEntries) {
      add(n, v, false);
    }
    for (const [n, v] of entries(pkg.peerDependencies)) {
      add(n, v, false);
    }
  }
  if (!prodOnly) {
    for (const [n, v] of entries(pkg.devDependencies)) {
      add(n, v, true);
    }
  }

  return deps;
}

export async function analyze(
  directory: string,
  options: AnalyzeOptions = {}
): Promise<AnalysisResult> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("analysis options must be an object");
  }

  const { prodOnly = false, devOnly = false, onProgress } = options;

  if (typeof prodOnly !== "boolean" || typeof devOnly !== "boolean") {
    throw new Error("prodOnly and devOnly options must be booleans");
  }

  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new Error("onProgress option must be a function");
  }

  if (typeof directory !== "string" || directory.trim().length === 0) {
    throw new Error("analysis directory must be a non-empty string");
  }

  if (prodOnly && devOnly) {
    throw new Error("prodOnly and devOnly cannot be used together");
  }

  const pkgPath = path.join(directory, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`No package.json found at ${pkgPath}`);
  }

  const raw = fs.readFileSync(pkgPath, "utf8");
  const pkg: PackageJson = JSON.parse(raw);
  if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) {
    throw new Error(`package.json at ${pkgPath} must contain a JSON object`);
  }

  const deps = collectDeclaredDependencies(pkg, { prodOnly, devOnly });

  // One batched request for all download counts instead of one per dependency.
  // This is what keeps the whole run under the rate limit.
  // Non-semver specifiers are skipped below, so do not query external services
  // for dependencies that cannot be scored in the first place.
  const scorableNames = deps
    .filter(([, version]) => parseVersion(stripVersionRange(version)) !== null)
    .map(([name]) => name);
  const downloads = await fetchWeeklyDownloadsMap(scorableNames);

  const tasks = deps.map(
    ([name, version, isDev]) =>
      () => {
        if (parseVersion(stripVersionRange(version)) === null) {
          return Promise.resolve(null);
        }
        return analyzePackage(name, version, isDev, downloads.get(name) ?? null);
      }
  );

  const rawResults = await runConcurrent(tasks, CONCURRENCY, onProgress);
  const results = rawResults.filter(
    (r): r is DependencyHealth => r !== null
  );

  // analyzePackage drops dependencies that 404 on the registry or use
  // non-semver specifiers that cannot be parsed. Reporting them keeps the
  // coverage of the score visible instead of narrowing it silently.
  const skippedDependencies = collectSkippedDependencies(deps, rawResults);

  // Sort ascending - worst first
  results.sort((a, b) => a.score - b.score);

  // An empty analysis is evidence for no score at all. The fallback stays a
  // number so the JSON schema keeps its shape for API consumers; the CLI
  // refuses to present it as a healthy verdict and fails a --min-score gate
  // when the emptiness comes from skipped dependencies rather than from a
  // package.json that declares none.
  const overallScore =
    results.length > 0
      ? Math.round(
          (results.reduce((sum, d) => sum + d.score, 0) / results.length) * 10
        ) / 10
      : 10;

  const summary = {
    critical: results.filter((d) => d.score <= 3).length,
    warning: results.filter((d) => d.score > 3 && d.score <= 6).length,
    healthy: results.filter((d) => d.score > 6).length,
    total: results.length,
  };

  return {
    packageName:
      typeof pkg.name === "string" && pkg.name.trim().length > 0
        ? pkg.name
        : path.basename(directory),
    packageVersion:
      typeof pkg.version === "string" && pkg.version.trim().length > 0
        ? pkg.version
        : "0.0.0",
    analyzedAt: new Date(),
    dependencies: results,
    skippedDependencies,
    overallScore,
    summary,
  };
}

// Exported for tests: 404 detection and transient retryable HTTP status checks.
export const isNotFoundForTest = isNotFound;
export const isRetryableStatusForTest = isRetryableStatus;

// Exported for tests: the scoring rules are where the rate-limit bug surfaced.
export const computeScoreForTest = computeScore;
export const scorePopularityForTest = scorePopularity;
// Exported for tests: the batch parser is where the single-package shape bug surfaced.
export const parseDownloadsBatchForTest = parseDownloadsBatch;
// Exported for tests: the version fallback is where the missing dist-tag bug surfaced.
export const resolveLatestVersionForTest = resolveLatestVersion;
// Exported for tests: the retry loop handles transient registry and rate-limit errors.
export const fetchJsonWithRetryForTest = fetchJsonWithRetry;
// Exported for tests: stripping version range prefixes with spaces.
export const stripVersionRangeForTest = stripVersionRange;
// Exported for tests: computing version delta between installed and latest.
export const computeVersionDeltaForTest = computeVersionDelta;
export const collectSkippedDependenciesForTest = collectSkippedDependencies;
export const parsePublishedDateForTest = parsePublishedDate;
export const scoreRecencyForTest = scoreRecency;
export const collectDeclaredDependenciesForTest = collectDeclaredDependencies;
export const splitDownloadBatchesForTest = splitDownloadBatches;
