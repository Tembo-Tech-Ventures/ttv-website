import { execFileSync } from "node:child_process";

/**
 * CI security audit with an explicit, expiring exception list.
 *
 * Fails on any high/critical advisory that is not allowlisted below. The
 * allowlist exists for advisories whose only fix is a breaking upgrade tracked
 * separately, each with the reason its attack surface is not exercised here.
 * Remove an entry as soon as its fix lands, so a regression fails loudly.
 *
 * Astro 7.3 and Sharp 0.35.5 patched the earlier Astro and Sharp exceptions,
 * and GitHub withdrew the braces advisory (GHSA-vfj7-8cjw-p6xm) on 2026-10-23.
 */
export const ALLOWLISTED_ADVISORIES = new Set([
  // domutils <= 4.0.2, published 2026-12-22; fixed only in domutils 4.1.0.
  // The one path is astro -> svgo 4.1.0 -> css-select 6 -> domutils 3.2.2.
  // css-select 6 takes domutils ^3, and svgo 4.1.0 (the latest, also required
  // by Astro 7.5) still pins css-select ^6, so no compatible upgrade exists.
  // Astro imports svgo only inside its opt-in `svgoOptimizer`, which TTV never
  // configures, so these functions never run on any input. Guarded by
  // audit-ci.test.mjs. Remove these when a svgo release takes css-select 7 and
  // the lock resolves domutils >= 4.1.0.
  "GHSA-42h4-gpjh-8xhf", // removeSubsets() CPU use (high)
  "GHSA-67qx-9g9r-35qr", // getFeed() nested media items (high)
  "GHSA-qx47-vpjg-465w", // find()/findAll() quadratic time (moderate)
  "GHSA-f3vc-4w2g-4762", // text extraction stack overflow (moderate)
  "GHSA-5pwf-qwq7-cwxj", // findOne()/existsOne()/getElementById() stack overflow (moderate)
  "GHSA-pvqx-4ghw-x6gp", // node position comparison quadratic time (moderate)
]);

const FAILING_SEVERITIES = new Set(["high", "critical"]);

function advisoryId(url) {
  const match = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i.exec(url ?? "");
  return match ? match[0] : null;
}

/**
 * Evaluate an `npm audit --json` report. A package fails when its severity is
 * high/critical and at least one of its own advisories (objects in `via`;
 * strings are transitive references counted at their source package) is not
 * allowlisted.
 */
export function evaluateAudit(report, allowlist = ALLOWLISTED_ADVISORIES) {
  const failures = [];
  const allowed = [];

  for (const [name, vuln] of Object.entries(report.vulnerabilities ?? {})) {
    if (!FAILING_SEVERITIES.has(vuln.severity)) continue;

    const advisories = (vuln.via ?? [])
      .filter((via) => typeof via === "object" && via !== null)
      .map((via) => ({ id: advisoryId(via.url), title: via.title ?? "" }));

    if (advisories.length === 0) continue;

    const unlisted = advisories.filter((a) => !a.id || !allowlist.has(a.id));
    if (unlisted.length > 0) {
      failures.push({ name, severity: vuln.severity, advisories: unlisted });
    } else {
      allowed.push({ name, severity: vuln.severity, advisories });
    }
  }

  return { ok: failures.length === 0, failures, allowed };
}

function runNpmAudit() {
  try {
    return execFileSync("npm", ["audit", "--json"], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    // npm audit exits non-zero when vulnerabilities exist; the JSON report is
    // still on stdout. Anything without parseable stdout is a real failure.
    if (error && typeof error.stdout === "string" && error.stdout.length > 0) {
      return error.stdout;
    }
    throw error;
  }
}

export function main() {
  const report = JSON.parse(runNpmAudit());
  const { ok, failures, allowed } = evaluateAudit(report);

  for (const entry of allowed) {
    console.log(
      `allowlisted: ${entry.name} (${entry.severity}) — ${entry.advisories
        .map((a) => a.id)
        .join(", ")}`
    );
  }

  if (!ok) {
    for (const entry of failures) {
      console.error(
        `FAIL: ${entry.name} (${entry.severity}) — ${entry.advisories
          .map((a) => `${a.id ?? "unknown-id"} ${a.title}`.trim())
          .join("; ")}`
      );
    }
    console.error(
      "High/critical advisories found outside the allowlist. Fix them or, if the only fix is a tracked major upgrade, extend ALLOWLISTED_ADVISORIES with justification."
    );
    process.exitCode = 1;
    return;
  }

  console.log("npm audit: no unallowlisted high/critical advisories.");
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  main();
}
