import { describe, expect, it, vi } from "vitest";
import {
  FeedbackCliError,
  buildFeedbackRequest,
  formatThemeList,
  formatFeedbackList,
  parseFeedbackCliArgs,
  resolveConfig,
  runFeedbackCli,
} from "./feedback.mjs";

const TOKEN = `ttv_pat_${"a".repeat(64)}`;
const SAM_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
const GRANT = `ttv_sag_${"c".repeat(64)}`;
const ITEM = {
  id: "fb1",
  kind: "BUG",
  status: "NEW",
  message: "Apply button does nothing\nsecond line",
  page: { url: "https://tembotechventures.com/dashboard/apply", title: "Apply" },
  attachments: [
    {
      id: "a1",
      url: "https://tembotechventures.com/api/feedback/attachments/a1",
      contentType: "image/webp",
    },
  ],
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe("parseFeedbackCliArgs", () => {
  it("parses commands, ids and options", () => {
    expect(parseFeedbackCliArgs(["list", "--status=all", "--json"])).toEqual({
      command: "list",
      options: { status: "all", json: true },
    });
    expect(parseFeedbackCliArgs(["resolve", "fb1", "--response=Fixed = done", "--url=https://x/1"])).toEqual({
      command: "resolve",
      id: "fb1",
      options: { response: "Fixed = done", url: "https://x/1" },
    });
  });

  it("rejects unknown commands, stray options, missing ids and silent closes", () => {
    expect(() => parseFeedbackCliArgs(["delete", "fb1"])).toThrow(FeedbackCliError);
    expect(() => parseFeedbackCliArgs(["claim", "fb1", "--response=x"])).toThrow(/Unknown option/);
    expect(() => parseFeedbackCliArgs(["show"])).toThrow("show needs exactly one id.");
    expect(() => parseFeedbackCliArgs(["list", "fb1"])).toThrow(/no id/);
    expect(() => parseFeedbackCliArgs(["decline", "fb1"])).toThrow(/needs --response/);
  });
});

describe("resolveConfig", () => {
  it("requires a well-formed PAT and HTTPS outside localhost", () => {
    expect(() => resolveConfig({})).toThrow(
      /exec_with_secrets with oidc.audience "<site>\/feedback-triage", or set TTV_FEEDBACK_TOKEN or TTV_PERSONAL_ACCESS_TOKEN to an admin personal access token/
    );
    expect(() => resolveConfig({ TTV_FEEDBACK_TOKEN: "ttv_pat_short" })).toThrow(
      /TTV_FEEDBACK_TOKEN is not an admin personal access token/
    );
    expect(() =>
      resolveConfig({ TTV_FEEDBACK_TOKEN: TOKEN, TTV_BASE_URL: "http://staging.example" })
    ).toThrow(/HTTPS/);
    expect(resolveConfig({ TTV_FEEDBACK_TOKEN: TOKEN })).toEqual({
      samToken: null,
      token: TOKEN,
      baseUrl: "https://tembotechventures.com",
    });
    expect(
      resolveConfig({ TTV_FEEDBACK_TOKEN: TOKEN, TTV_BASE_URL: "http://127.0.0.1:4321/x" }).baseUrl
    ).toBe("http://127.0.0.1:4321");
  });
});

describe("token selection", () => {
  const OTHER = `ttv_pat_${"b".repeat(64)}`;

  it("prefers the dedicated feedback token and falls back to the project PAT", () => {
    expect(resolveConfig({ TTV_FEEDBACK_TOKEN: TOKEN, TTV_PERSONAL_ACCESS_TOKEN: OTHER }).token).toBe(TOKEN);
    expect(resolveConfig({ TTV_FEEDBACK_TOKEN: " ", TTV_PERSONAL_ACCESS_TOKEN: OTHER }).token).toBe(OTHER);
  });

  it("explains SAM's secret placeholders instead of sending them", () => {
    expect(() =>
      resolveConfig({ TTV_PERSONAL_ACCESS_TOKEN: "__SAM_SECRET_PLACEHOLDER__" })
    ).toThrow(/TTV_PERSONAL_ACCESS_TOKEN is not .* exec_with_secrets/);
  });
});

describe("SAM OIDC credentials", () => {
  it("takes SAM's token alone, or with a PAT to fall back on", () => {
    expect(resolveConfig({ SAM_OIDC_TOKEN: SAM_TOKEN })).toEqual({
      samToken: SAM_TOKEN,
      token: null,
      baseUrl: "https://tembotechventures.com",
    });
    expect(resolveConfig({ SAM_OIDC_TOKEN: SAM_TOKEN, TTV_FEEDBACK_TOKEN: TOKEN })).toMatchObject({ samToken: SAM_TOKEN, token: TOKEN });
  });

  it("ignores a placeholder PAT while SAM's token is usable, and the reverse", () => {
    expect(resolveConfig({ SAM_OIDC_TOKEN: SAM_TOKEN, TTV_FEEDBACK_TOKEN: "__SAM_SECRET_REQUIRED__" }).token).toBeNull();
    expect(resolveConfig({ SAM_OIDC_TOKEN: "__SAM_SECRET_REQUIRED__", TTV_FEEDBACK_TOKEN: TOKEN })).toMatchObject({ samToken: null, token: TOKEN });
    expect(() => resolveConfig({ SAM_OIDC_TOKEN: "__SAM_SECRET_REQUIRED__" })).toThrow(/SAM_OIDC_TOKEN is not a SAM OIDC token/);
  });
});

describe("buildFeedbackRequest", () => {
  it("maps each command onto the admin API", () => {
    expect(buildFeedbackRequest({ command: "list", options: { status: "NEW", kind: "BUG" } })).toEqual({
      method: "GET",
      path: "/api/admin/feedback?status=NEW&kind=BUG",
    });
    expect(buildFeedbackRequest({ command: "list", options: {} }).path).toBe("/api/admin/feedback");
    expect(buildFeedbackRequest({ command: "claim", id: "fb/1", options: { note: "run 7" } })).toEqual({
      method: "PATCH",
      path: "/api/admin/feedback/fb%2F1",
      body: { status: "IN_PROGRESS", expectedStatus: "NEW", adminNote: "run 7" },
    });
    expect(
      buildFeedbackRequest({ command: "resolve", id: "fb1", options: { response: "Fixed", url: "https://x/1" } })
        .body
    ).toEqual({ status: "RESOLVED", response: "Fixed", resolutionUrl: "https://x/1" });
    expect(buildFeedbackRequest({ command: "decline", id: "fb1", options: { response: "Not now" } }).body).toEqual({
      status: "DECLINED",
      response: "Not now",
    });
  });
});

describe("theme commands", () => {
  it("parse two ids for attach and require a public-safe title and kind to create", () => {
    expect(parseFeedbackCliArgs(["attach", "n1", "t1"])).toEqual({
      command: "attach",
      id: "n1",
      themeId: "t1",
      options: {},
    });
    expect(() => parseFeedbackCliArgs(["attach", "n1"])).toThrow("attach needs id and themeId.");
    expect(() => parseFeedbackCliArgs(["theme-create", "--kind=IDEA"])).toThrow(
      /needs --title=… : titles may be published/
    );
    expect(() => parseFeedbackCliArgs(["themes", "t1"])).toThrow("themes takes no id.");
    expect(() => parseFeedbackCliArgs(["constructor"])).toThrow(/Usage/);
  });

  it("map onto the theme API", () => {
    const build = (argv) => buildFeedbackRequest(parseFeedbackCliArgs(argv));
    expect(build(["list", "--untriaged", "--theme=t1"]).path).toBe(
      "/api/admin/feedback?untriaged=1&themeId=t1"
    );
    expect(build(["sensitive", "n1", "--note=Wellbeing; raised with owner"]).body).toEqual({
      sensitive: true,
      adminNote: "Wellbeing; raised with owner",
    });
    expect(build(["attach", "n1", "t1"])).toEqual({
      method: "PATCH",
      path: "/api/admin/feedback/n1",
      body: { themeId: "t1" },
    });
    expect(build(["detach", "n1"]).body).toEqual({ themeId: null });
    expect(build(["reply", "n1", "--response=Try reloading once; a fix is coming."]).body).toEqual({
      response: "Try reloading once; a fix is coming.",
    });
    expect(() => build(["reply", "n1"])).toThrow(/needs --response/);
    expect(build(["themes", "--status=all"]).path).toBe("/api/admin/feedback/themes?status=all");
    expect(build(["theme", "t1"])).toEqual({ method: "GET", path: "/api/admin/feedback/themes/t1" });
    expect(build(["theme-create", "--title=Dark mode", "--kind=IDEA", "--change=ADD"])).toEqual({
      method: "POST",
      path: "/api/admin/feedback/themes",
      body: { title: "Dark mode", kind: "IDEA", change: "ADD" },
    });
    expect(
      build([
        "theme-update",
        "t1",
        "--status=SHIPPED",
        "--pr=https://x/pull/2",
        "--message=It's live",
        "--note=Digest 2026-10-26",
      ])
    ).toEqual({
      method: "PATCH",
      path: "/api/admin/feedback/themes/t1",
      body: {
        status: "SHIPPED",
        prUrl: "https://x/pull/2",
        studentMessage: "It's live",
        decisionNote: "Digest 2026-10-26",
      },
    });
    expect(() => build(["theme-update", "t1"])).toThrow(/at least one option/);
  });

  it("prints themes with their readiness", () => {
    const output = formatThemeList({
      items: [
        {
          id: "t1",
          status: "COLLECTING",
          kind: "IDEA",
          title: "Dark mode",
          stats: { students: 3, recentStudents: 3 },
          assessment: { readyToPropose: true, reason: "3 students raised this in the last 60 days." },
        },
      ],
    });
    expect(output).toBe(
      "t1  COLLECTING  IDEA      3 students (3 recent)  READY\n    Dark mode\n    3 students raised this in the last 60 days."
    );
    expect(formatThemeList({ items: [] })).toBe("(no themes match)");
  });
});

describe("formatFeedbackList", () => {
  it("prints one scannable entry per item", () => {
    const output = formatFeedbackList({ counts: { NEW: 1, IN_PROGRESS: 0 }, items: [ITEM] });
    expect(output).toBe(
      "NEW 1 · IN_PROGRESS 0\nfb1  NEW         BUG       /dashboard/apply [1 img]\n    Apply button does nothing"
    );
    expect(formatFeedbackList({ counts: { NEW: 0 }, items: [] })).toContain("no feedback matches");
  });
});

describe("runFeedbackCli", () => {
  it("sends the token, never prints it, and downloads screenshots", async () => {
    const fetchImpl = vi.fn(async (url) =>
      String(url).includes("/attachments/")
        ? new Response(new Uint8Array([1, 2, 3]))
        : jsonResponse(ITEM)
    );
    const write = vi.fn(async () => undefined);
    const log = vi.fn();

    await runFeedbackCli(["show", "fb1", "--download=/tmp/ttv-feedback-test"], {
      env: { TTV_FEEDBACK_TOKEN: TOKEN },
      fetchImpl,
      log,
      write,
    });

    expect(fetchImpl.mock.calls[0][0].toString()).toBe(
      "https://tembotechventures.com/api/admin/feedback/fb1"
    );
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(fetchImpl.mock.calls[1][0]).toBe(ITEM.attachments[0].url);
    expect(write).toHaveBeenCalledWith("/tmp/ttv-feedback-test/fb1-1.webp", new Uint8Array([1, 2, 3]));
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it("refuses to send the token to another origin", async () => {
    const foreign = {
      ...ITEM,
      attachments: [{ ...ITEM.attachments[0], url: "https://evil.example/a1" }],
    };
    const fetchImpl = vi.fn(async () => jsonResponse(foreign));
    await expect(
      runFeedbackCli(["show", "fb1", "--download=/tmp/ttv-feedback-test"], {
        env: { TTV_FEEDBACK_TOKEN: TOKEN },
        fetchImpl,
        log: vi.fn(),
        write: vi.fn(),
      })
    ).rejects.toThrow("Refusing to send the token to https://evil.example/a1.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("surfaces API errors, including a lost claim race", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: "Feedback is IN_PROGRESS, not NEW." }, 409)
    );
    await expect(
      runFeedbackCli(["claim", "fb1"], { env: { TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log: vi.fn() })
    ).rejects.toThrow("PATCH /api/admin/feedback/fb1 failed (409): Feedback is IN_PROGRESS, not NEW.");
  });

  it("prints the summary list by default and raw JSON on request", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ counts: { NEW: 1 }, items: [ITEM] }));
    const log = vi.fn();
    await runFeedbackCli(["list"], { env: { TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log });
    expect(log.mock.calls[0][0]).toMatch(/^NEW 1/);

    await runFeedbackCli(["list", "--json"], { env: { TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log });
    expect(JSON.parse(log.mock.calls[1][0]).items[0].id).toBe("fb1");
  });
});

describe("runFeedbackCli with a SAM OIDC token", () => {
  const LIST = { counts: { NEW: 1 }, items: [ITEM] };
  const granted = () => jsonResponse({ grant: GRANT, grantId: "g1", purpose: "feedback-triage" }, 201);

  it("exchanges the token once, uses the grant, revokes it, and never prints either", async () => {
    const fetchImpl = vi.fn(async (url, init) => {
      if (url.toString().endsWith("/api/sam-agent/grant")) return init.method === "POST" ? granted() : jsonResponse({ revoked: true });
      return jsonResponse(LIST);
    });
    const log = vi.fn();
    const warn = vi.fn();
    await runFeedbackCli(["list", "--json"], { env: { SAM_OIDC_TOKEN: SAM_TOKEN }, fetchImpl, log, warn });

    expect(fetchImpl.mock.calls.map(([url, init]) => [init.method ?? "GET", url.toString(), init.headers.Authorization])).toEqual([
      ["POST", "https://tembotechventures.com/api/sam-agent/grant", `Bearer ${SAM_TOKEN}`],
      ["GET", "https://tembotechventures.com/api/admin/feedback", `Bearer ${GRANT}`],
      ["DELETE", "https://tembotechventures.com/api/sam-agent/grant", `Bearer ${GRANT}`],
    ]);
    const printed = JSON.stringify([...log.mock.calls, ...warn.mock.calls]);
    expect(printed).not.toContain(SAM_TOKEN);
    expect(printed).not.toContain(GRANT);
    expect(warn).not.toHaveBeenCalled();
  });

  it("revokes the grant even when the command fails", async () => {
    const fetchImpl = vi.fn(async (url, init) => {
      if (url.toString().endsWith("/api/sam-agent/grant")) return init.method === "POST" ? granted() : jsonResponse({ revoked: true });
      return jsonResponse({ error: "Feedback not found." }, 404);
    });
    await expect(
      runFeedbackCli(["show", "nope"], { env: { SAM_OIDC_TOKEN: SAM_TOKEN }, fetchImpl, log: vi.fn(), warn: vi.fn() })
    ).rejects.toThrow(/404/);
    expect(fetchImpl.mock.calls.at(-1)[1].method).toBe("DELETE");
  });

  it("falls back to the PAT when the exchange is refused, and says why", async () => {
    const fetchImpl = vi.fn(async (url) =>
      url.toString().endsWith("/api/sam-agent/grant") ? jsonResponse({ error: "Not found." }, 404) : jsonResponse(LIST)
    );
    const warn = vi.fn();
    await runFeedbackCli(["list", "--json"], { env: { SAM_OIDC_TOKEN: SAM_TOKEN, TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log: vi.fn(), warn });
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("Using the personal access token instead. SAM agent grant unavailable (404): Not found.");
  });

  it("falls back when the site can't be reached for the exchange", async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.toString().endsWith("/api/sam-agent/grant")) throw new TypeError("fetch failed");
      return jsonResponse(LIST);
    });
    const warn = vi.fn();
    await runFeedbackCli(["list", "--json"], { env: { SAM_OIDC_TOKEN: SAM_TOKEN, TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log: vi.fn(), warn });
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(warn.mock.calls[0][0]).toMatch(/SAM agent grant unavailable: could not reach/);
  });

  it.each([401, 403, 429])("never falls back on a %i refusal, so a PAT can't step around the allow-list", async (status) => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: "Refused." }, status));
    await expect(
      runFeedbackCli(["list"], { env: { SAM_OIDC_TOKEN: SAM_TOKEN, TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log: vi.fn(), warn: vi.fn() })
    ).rejects.toThrow(`SAM agent grant refused (${status}): Refused.`);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails with the server's reason when there is no PAT to fall back on", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: "This SAM project, user or agent profile may not use feedback-triage." }, 403));
    await expect(
      runFeedbackCli(["list"], { env: { SAM_OIDC_TOKEN: SAM_TOKEN }, fetchImpl, log: vi.fn(), warn: vi.fn() })
    ).rejects.toThrow("SAM agent grant refused (403): This SAM project, user or agent profile may not use feedback-triage.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("a credential the site doesn't accept", () => {
  it("fails on the redirect to sign-in instead of following it to an HTML page", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: "/auth/login" } }));
    await expect(
      runFeedbackCli(["list"], { env: { TTV_FEEDBACK_TOKEN: TOKEN }, fetchImpl, log: vi.fn() })
    ).rejects.toThrow("GET /api/admin/feedback failed (302): the site sent the request to sign in, so the credential was not accepted.");
    expect(fetchImpl.mock.calls[0][1].redirect).toBe("manual");
  });
});
