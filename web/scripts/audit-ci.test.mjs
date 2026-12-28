import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TTV_IMAGE_SERVICE } from "../astro.config.mjs";
import { ALLOWLISTED_ADVISORIES, evaluateAudit } from "./audit-ci.mjs";

const DOMUTILS_ADVISORIES = [
  "GHSA-42h4-gpjh-8xhf",
  "GHSA-67qx-9g9r-35qr",
  "GHSA-qx47-vpjg-465w",
  "GHSA-f3vc-4w2g-4762",
  "GHSA-5pwf-qwq7-cwxj",
  "GHSA-pvqx-4ghw-x6gp",
];

const advisory = (id, title = "Example advisory") => ({
  url: `https://github.com/advisories/${id}`,
  title,
});

describe("evaluateAudit", () => {
  it("keeps runtime image processing off the vulnerable Sharp path", () => {
    expect(TTV_IMAGE_SERVICE).toBe("cloudflare-binding");
  });

  it("passes a clean report", () => {
    expect(evaluateAudit({ vulnerabilities: {} }).ok).toBe(true);
  });

  it("fails on a high advisory outside the allowlist", () => {
    const result = evaluateAudit(
      {
        vulnerabilities: {
          leftpad: {
            severity: "high",
            via: [advisory("GHSA-aaaa-bbbb-cccc")],
          },
        },
      },
      new Set()
    );
    expect(result.ok).toBe(false);
    expect(result.failures[0].name).toBe("leftpad");
    expect(result.failures[0].advisories[0].id).toBe("GHSA-aaaa-bbbb-cccc");
  });

  it("passes allowlisted high advisories and reports them", () => {
    const result = evaluateAudit(
      {
        vulnerabilities: {
          astro: {
            severity: "high",
            via: [advisory("GHSA-4g3v-8h47-v7g6")],
          },
        },
      },
      new Set(["GHSA-4g3v-8h47-v7g6"])
    );
    expect(result.ok).toBe(true);
    expect(result.allowed).toHaveLength(1);
  });

  it.each(["GHSA-q84f-53jg-9ppm", "GHSA-r4xp-prcw-77qf", "GHSA-965c-763c-88jm", "GHSA-44jh-23m7-hpcf", "GHSA-q747-mqgr-4gh7"])("rejects the patched better-auth advisory %s if reintroduced", (id) => {
    const via = [{
      url: `https://github.com/advisories/${id}`,
      severity: "critical",
    }];
    expect(evaluateAudit({ vulnerabilities: { "better-auth": { severity: "critical", via } } }).ok).toBe(false);
  });

  it("allowlists only the domutils advisories that svgo's unused path carries", () => {
    expect([...ALLOWLISTED_ADVISORIES].toSorted()).toEqual(DOMUTILS_ADVISORIES.toSorted());
  });

  it("passes the domutils advisories only while they are allowlisted", () => {
    const report = {
      vulnerabilities: {
        domutils: { severity: "high", via: DOMUTILS_ADVISORIES.map((id) => advisory(id)) },
        "css-select": { severity: "high", via: ["domutils"] },
      },
    };
    expect(evaluateAudit(report).ok).toBe(true);
    expect(evaluateAudit(report, new Set()).ok).toBe(false);
  });

  it("keeps domutils reachable only through svgo's css-select", () => {
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    const dependents = Object.entries(lock.packages)
      .filter(([, pkg]) => pkg.dependencies?.domutils || pkg.peerDependencies?.domutils)
      .map(([path]) => path);
    const domutils = Object.entries(lock.packages)
      .filter(([path]) => path.endsWith("node_modules/domutils"))
      .map(([path, pkg]) => [path, pkg.version]);

    expect(dependents).toEqual(["node_modules/css-select"]);
    expect(domutils).toEqual([["node_modules/domutils", expect.stringMatching(/^3\./)]]);
    expect(lock.packages["node_modules/svgo"].dependencies["css-select"]).toBe("^6.0.0");
    const cssSelectDependents = Object.entries(lock.packages)
      .filter(([, pkg]) => pkg.dependencies?.["css-select"])
      .map(([path]) => path);
    expect(cssSelectDependents).toEqual(["node_modules/svgo"]);
  });

  it("never turns on Astro's svgo optimizer, the only caller of domutils", () => {
    const config = readFileSync(new URL("../astro.config.mjs", import.meta.url), "utf8");
    expect(config).not.toMatch(/svgo/i);
  });

  it.each([
    ["astro", "GHSA-4g3v-8h47-v7g6"],
    ["astro", "GHSA-f48w-9m4c-m7f5"],
    ["astro", "GHSA-7pw4-f3q4-r2p2"],
    ["astro", "GHSA-376h-93r7-7g6f"],
    ["astro", "GHSA-26w7-cxv4-gfx2"],
    ["sharp", "GHSA-f88m-g3jw-g9cj"],
    ["sharp", "GHSA-rgj7-g3m4-5g8c"],
    ["sharp", "GHSA-wq5f-xc86-pv6w"],
    ["braces", "GHSA-vfj7-8cjw-p6xm"],
  ])("rejects the retired %s exception %s if it is reported again", (name, id) => {
    const result = evaluateAudit({
      vulnerabilities: { [name]: { severity: "high", via: [advisory(id)] } },
    });

    expect(result.ok).toBe(false);
    expect(result.allowed).toEqual([]);
    expect(result.failures[0].advisories[0].id).toBe(id);
  });

  it("fails when a package mixes allowlisted and unlisted advisories", () => {
    const result = evaluateAudit(
      {
        vulnerabilities: {
          astro: {
            severity: "high",
            via: [advisory("GHSA-4g3v-8h47-v7g6"), advisory("GHSA-zzzz-yyyy-xxxx")],
          },
        },
      },
      new Set(["GHSA-4g3v-8h47-v7g6"])
    );
    expect(result.ok).toBe(false);
    expect(result.failures[0].advisories).toHaveLength(1);
    expect(result.failures[0].advisories[0].id).toBe("GHSA-zzzz-yyyy-xxxx");
  });

  it("ignores moderate/low severities and transitive string references", () => {
    const result = evaluateAudit(
      {
        vulnerabilities: {
          esbuild: { severity: "moderate", via: [advisory("GHSA-mmmm-nnnn-oooo")] },
          wrangler: { severity: "high", via: ["miniflare"] },
        },
      },
      new Set()
    );
    expect(result.ok).toBe(true);
  });

  it("fails critical advisories with missing ids rather than skipping them", () => {
    const result = evaluateAudit(
      {
        vulnerabilities: {
          mystery: { severity: "critical", via: [{ url: "https://example.com", title: "?" }] },
        },
      },
      new Set()
    );
    expect(result.ok).toBe(false);
  });
});
