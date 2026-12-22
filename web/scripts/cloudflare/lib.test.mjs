import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGeneratedWranglerConfig,
  deleteAiGatewayByName,
  deleteContainerAppByName,
  deleteQueueByName,
  deleteR2BucketObject,
  deleteVectorizeIndexByName,
  deriveAgentEnvironmentName,
  deriveEnvironmentContext,
  ensureAiGateway,
  findD1DatabaseByName,
  getSecretBindings,
  listContainerApplications,
  listR2BucketObjectsPage,
  queryD1Database,
  removeQueueWorkerConsumer,
  resolveDeploymentMetadata,
} from "./lib.mjs";

beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc-123");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "cf-token");
  vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "staging");
  vi.stubEnv("BETTER_AUTH_SECRET", "better-auth-secret");
  vi.stubEnv("GITHUB_CLIENT_ID", "gh-id");
  vi.stubEnv("GITHUB_CLIENT_SECRET", "gh-secret");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("deriveEnvironmentContext", () => {
  it("derives an AI gateway name alongside other resources", () => {
    const context = deriveEnvironmentContext();
    expect(context.aiGatewayName).toBe("ttv-website-ai-staging");
  });

  it("derives the container application name from the worker name", () => {
    const context = deriveEnvironmentContext();
    expect(context.containerAppName).toBe(
      "ttv-website-staging-ffmpegcontainer"
    );
  });

  it("produces the correct container app name for agent-pr-72", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-72");
    const context = deriveEnvironmentContext();
    expect(context.workerName).toBe("ttv-website-agent-pr-72");
    expect(context.containerAppName).toBe(
      "ttv-website-agent-pr-72-ffmpegcontainer"
    );
  });

  it("truncates overlong container app names consistently", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-" + "x".repeat(60));
    const context = deriveEnvironmentContext();
    expect(context.containerAppName.length).toBeLessThanOrEqual(63);
    expect(context.containerAppName).toBe(
      context.workerName.length + 1 + "ffmpegcontainer".length > 63
        ? `${context.workerName}-ffmpegcontainer`.slice(0, 63)
        : `${context.workerName}-ffmpegcontainer`
    );
  });
});

describe("deriveAgentEnvironmentName", () => {
  it("derives a stable, isolated name from the SAM task", () => {
    expect(
      deriveAgentEnvironmentName({
        SAM_TASK_ID: "01KXH3N3SGB464KS2P2H14537E",
      })
    ).toBe("agent-ks2p2h14537e");
  });

  it("falls back to the workspace identity", () => {
    expect(
      deriveAgentEnvironmentName({
        SAM_WORKSPACE_ID: "01KXH3N61664JNFQ225YJ8DFPS",
      })
    ).toBe("agent-fq225yj8dfps");
  });

  it("accepts only explicitly agent-prefixed overrides", () => {
    expect(
      deriveAgentEnvironmentName({
        CLOUDFLARE_ENVIRONMENT_NAME: "Agent Feature 42",
      })
    ).toBe("agent-feature-42");
    expect(() =>
      deriveAgentEnvironmentName({
        CLOUDFLARE_ENVIRONMENT_NAME: "staging",
      })
    ).toThrow('must start with "agent-"');
  });

  it("fails without a SAM identity or explicit name", () => {
    expect(() => deriveAgentEnvironmentName({})).toThrow(
      "Unable to derive an agent environment"
    );
  });
});

describe("resolveDeploymentMetadata", () => {
  it("prefers an explicit version for direct agent deploys", () => {
    expect(
      resolveDeploymentMetadata({
        CLOUDFLARE_ENVIRONMENT_NAME: "agent-123",
        CLOUDFLARE_DEPLOYMENT_VERSION: "deadbeef",
        GITHUB_SHA: "ignored",
      })
    ).toEqual({ environment: "agent-123", version: "deadbeef" });
  });

  it("uses GitHub and SAM identifiers as fallbacks", () => {
    expect(
      resolveDeploymentMetadata({
        CLOUDFLARE_ENVIRONMENT_NAME: "staging",
        GITHUB_SHA: "github-sha",
      })
    ).toEqual({ environment: "staging", version: "github-sha" });
    expect(
      resolveDeploymentMetadata({
        CLOUDFLARE_ENVIRONMENT_NAME: "agent-123",
        SAM_TASK_ID: "task-id",
      })
    ).toEqual({ environment: "agent-123", version: "task-id" });
  });
});

describe("createGeneratedWranglerConfig", () => {
  it("keeps retained read probe off by default and rejects noncanonical activation", () => {
    const settings={workerName:"ttv-staging",containerAppName:"container",d1Name:"db",d1Id:"id",bucketName:"bucket",queueName:"queue",vectorizeIndexName:"index",aiGatewayName:"gateway",primaryDomain:"staging.tembotechventures.com",betterAuthUrl:"https://staging.tembotechventures.com"};
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("STAGING_RETAINED_READ_PROBE_ENABLED");
    vi.stubEnv("CLOUDFLARE_STAGING_RETAINED_READ_PROBE_ENABLED","true");
    expect(createGeneratedWranglerConfig(settings).vars.STAGING_RETAINED_READ_PROBE_ENABLED).toBe("true");
    for(const environment of ["production","prod","agent-preview"]){vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME",environment);expect(()=>createGeneratedWranglerConfig(settings)).toThrow("canonical staging");}
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(()=>createGeneratedWranglerConfig({...settings,primaryDomain:"evil.example"})).toThrow("canonical staging");
  });
  it("enables retained demo only on explicit canonical staging configuration", () => {
    const settings = {workerName:"ttv-staging",containerAppName:"container",d1Name:"db",d1Id:"id",bucketName:"bucket",queueName:"queue",vectorizeIndexName:"index",aiGatewayName:"gateway",primaryDomain:"staging.tembotechventures.com",betterAuthUrl:"https://staging.tembotechventures.com"};
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("STAGING_DEMO_ENABLED");
    vi.stubEnv("CLOUDFLARE_STAGING_DEMO_ENABLED","true");
    expect(createGeneratedWranglerConfig(settings).vars.STAGING_DEMO_ENABLED).toBe("true");
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("AGENT_AUTH_ENABLED");
    for (const environment of ["production","prod","agent-preview"]) {
      vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME",environment);
      expect(()=>createGeneratedWranglerConfig(settings)).toThrow("canonical staging");
    }
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(()=>createGeneratedWranglerConfig({...settings,primaryDomain:"example.com"})).toThrow("canonical staging");
    expect(()=>createGeneratedWranglerConfig({...settings,betterAuthUrl:"https://example.com"})).toThrow("canonical staging");
  });

  it("switches test calls on only on the canonical staging deployment, and only when asked", () => {
    const settings = {workerName:"ttv-staging",containerAppName:"container",d1Name:"db",d1Id:"id",bucketName:"bucket",queueName:"queue",vectorizeIndexName:"index",aiGatewayName:"gateway",primaryDomain:"staging.tembotechventures.com",betterAuthUrl:"https://staging.tembotechventures.com"};
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("MEETINGS_TEST_CALLS");
    vi.stubEnv("CLOUDFLARE_MEETINGS_TEST_CALLS","true");
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("MEETINGS_TEST_CALLS");
    vi.stubEnv("CLOUDFLARE_MEETINGS_TEST_CALLS","on");
    expect(createGeneratedWranglerConfig(settings).vars.MEETINGS_TEST_CALLS).toBe("on");
    for (const environment of ["production","prod","agent-preview"]) {
      vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME",environment);
      expect(()=>createGeneratedWranglerConfig(settings)).toThrow("Test calls are switched on only on the canonical staging deployment.");
    }
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(()=>createGeneratedWranglerConfig({...settings,primaryDomain:"example.com"})).toThrow("canonical staging");
    // A preview needs no setting: its name opens them in the Worker.
    vi.stubEnv("CLOUDFLARE_MEETINGS_TEST_CALLS","");
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","agent-preview");
    expect(createGeneratedWranglerConfig({...settings,primaryDomain:undefined,betterAuthUrl:"https://x.workers.dev"}).vars).not.toHaveProperty("MEETINGS_TEST_CALLS");
  });

  it("passes SAM login settings only to the canonical staging deployment", () => {
    const settings = {workerName:"ttv-staging",containerAppName:"container",d1Name:"db",d1Id:"id",bucketName:"bucket",queueName:"queue",vectorizeIndexName:"index",aiGatewayName:"gateway",primaryDomain:"staging.tembotechventures.com",betterAuthUrl:"https://staging.tembotechventures.com"};
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("SAM_LOGIN_PROJECT_ID");
    vi.stubEnv("CLOUDFLARE_SAM_LOGIN_PROJECT_ID","project-1");
    // Both are needed: a project with nobody allowed stays off.
    expect(createGeneratedWranglerConfig(settings).vars).not.toHaveProperty("SAM_LOGIN_PROJECT_ID");
    vi.stubEnv("CLOUDFLARE_SAM_LOGIN_USER_IDS","user-1,user-2");
    expect(createGeneratedWranglerConfig(settings).vars).toMatchObject({SAM_LOGIN_PROJECT_ID:"project-1",SAM_LOGIN_USER_IDS:"user-1,user-2"});
    for (const environment of ["production","prod","agent-preview"]) {
      vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME",environment);
      expect(()=>createGeneratedWranglerConfig(settings)).toThrow("SAM login is allowed only on the canonical staging deployment.");
    }
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(()=>createGeneratedWranglerConfig({...settings,betterAuthUrl:"https://example.com"})).toThrow("canonical staging");
  });

  it("passes the feedback-triage SAM agent grant's allow-list to production and staging, all or nothing", () => {
    const production = {workerName:"ttv-production",containerAppName:"container",d1Name:"db",d1Id:"id",bucketName:"bucket",queueName:"queue",vectorizeIndexName:"index",aiGatewayName:"gateway",primaryDomain:"tembotechventures.com",betterAuthUrl:"https://tembotechventures.com"};
    const allowList = {SAM_FEEDBACK_TRIAGE_PROJECT_ID:"01KK26ZXDF2067T5592MBP4013",SAM_FEEDBACK_TRIAGE_USER_IDS:"user-1, user-2",SAM_FEEDBACK_TRIAGE_PROFILE_IDS:"01M5FFK2TEAN3DWR21V4DTKQ2H"};
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","production");
    expect(Object.keys(createGeneratedWranglerConfig(production).vars).filter((name) => name.startsWith("SAM_FEEDBACK_TRIAGE_"))).toEqual([]);
    for (const [name, value] of Object.entries(allowList)) vi.stubEnv(`CLOUDFLARE_${name}`, value);
    expect(createGeneratedWranglerConfig(production).vars).toMatchObject(allowList);
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","staging");
    expect(createGeneratedWranglerConfig({...production,primaryDomain:"staging.tembotechventures.com",betterAuthUrl:"https://staging.tembotechventures.com"}).vars).toMatchObject(allowList);
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","agent-pr-12");
    expect(()=>createGeneratedWranglerConfig({...production,primaryDomain:undefined,betterAuthUrl:"https://x.workers.dev"})).toThrow("SAM agent grants are never configured on agent previews.");
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME","production");
    vi.stubEnv("CLOUDFLARE_SAM_FEEDBACK_TRIAGE_PROFILE_IDS","");
    expect(()=>createGeneratedWranglerConfig(production)).toThrow("must all be set, or none");
    vi.stubEnv("CLOUDFLARE_SAM_FEEDBACK_TRIAGE_PROFILE_IDS","profile:not-an-id");
    expect(()=>createGeneratedWranglerConfig(production)).toThrow("must be SAM ids");
    vi.stubEnv("CLOUDFLARE_SAM_FEEDBACK_TRIAGE_PROFILE_IDS"," , ");
    expect(()=>createGeneratedWranglerConfig(production)).toThrow("must be SAM ids");
  });

  it("includes deployment identity and every runtime binding", () => {
    vi.stubEnv("CLOUDFLARE_DEPLOYMENT_VERSION", "deadbeef");
    vi.stubEnv("CLOUDFLARE_AGENT_AUTH_ENABLED", "true");
    const config = createGeneratedWranglerConfig({
      workerName: "ttv-agent",
      containerAppName: "ttv-agent-ffmpegcontainer",
      d1Name: "ttv-db-agent",
      d1Id: "db-id",
      bucketName: "ttv-files-agent",
      queueName: "ttv-queue-agent",
      vectorizeIndexName: "ttv-vector-agent",
      aiGatewayName: "ttv-ai-agent",
      betterAuthUrl: "https://ttv-agent.example.workers.dev",
    });

    expect(config.images).toEqual({ binding: "IMAGES" });
    expect(config.observability).toEqual({
      enabled: true,
      head_sampling_rate: 0.1,
    });
    expect(config.workers_dev).toBe(true);
    expect(config.preview_urls).toBe(true);
    expect(config.vars).toMatchObject({
      DEPLOYMENT_ENVIRONMENT: "staging",
      DEPLOYMENT_VERSION: "deadbeef",
      AGENT_AUTH_ENABLED: "true",
    });
    expect(config.d1_databases[0].binding).toBe("DB");
    expect(config.r2_buckets[0].binding).toBe("BUCKET");
    expect(config.ai.binding).toBe("AI");
    expect(config.vectorize[0].binding).toBe("VECTORIZE");
    expect(config.queues.producers[0].binding).toBe("RECORDING_QUEUE");
    expect(config.queues.consumers[0].max_batch_size).toBe(1);
    expect(config.queues.consumers[0].max_concurrency).toBe(1);
    expect(config.triggers).toEqual({ crons: ["*/15 * * * *"] });
    expect(config.durable_objects.bindings[0].name).toBe("FFMPEG_CONTAINER");
    expect(config.containers[0].name).toBe("ttv-agent-ffmpegcontainer");
    expect(config.containers[0].instance_type).toBe("standard-2");
    expect(config.containers[0].max_instances).toBe(2);
  });

  it("keeps agent bearer auth disabled unless it is explicitly enabled", () => {
    const config = createGeneratedWranglerConfig({
      workerName: "ttv-production",
      containerAppName: "ttv-production-ffmpegcontainer",
      d1Name: "ttv-db-production",
      d1Id: "db-id",
      bucketName: "ttv-files-production",
      queueName: "ttv-queue-production",
      vectorizeIndexName: "ttv-vector-production",
      aiGatewayName: "ttv-ai-production",
      betterAuthUrl: "https://example.com",
    });

    expect(config.vars).not.toHaveProperty("AGENT_AUTH_ENABLED");
  });

  it.each([
    ["production", false], ["Production", false], ["PRODUCTION", false],
    ["production-", false], [" production", false], ["--Production!!", false],
    ["staging", true], ["agent-pr-235", true], ["agent-feature-flags", true],
    ["preview", true],
  ])(
    "enables platform overrides only for non-production deployments (%s)",
    (environment, enabled) => {
      vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", environment);
      // A stray process variable cannot inject an override into production.
      vi.stubEnv("PLATFORM_FLAGS_OVERRIDE", "all");
      const context = deriveEnvironmentContext();
      const config = createGeneratedWranglerConfig({
        ...context,
        d1Id: "db-id",
        betterAuthUrl: "https://example.test",
      });
      expect(config.vars.DEPLOYMENT_ENVIRONMENT).toBe(environment.trim());
      if (!enabled) {
        expect(context.environmentSlug).toBe("production");
        expect(context.workerName).toMatch(/-production$/);
        expect(context.d1Name).toMatch(/-production$/);
        expect(config.vars).not.toHaveProperty("PLATFORM_FLAGS_OVERRIDE");
      } else {
        expect(config.vars.PLATFORM_FLAGS_OVERRIDE).toBe("all");
      }
    }
  );

  it("passes the SAM alert URL as a plain-text var only outside previews", () => {
    const shared = createGeneratedWranglerConfig({
      workerName: "ttv-production",
      containerAppName: "ttv-production-ffmpegcontainer",
      d1Name: "ttv-db-production",
      d1Id: "db-id",
      bucketName: "ttv-files-production",
      queueName: "ttv-queue-production",
      vectorizeIndexName: "ttv-vector-production",
      aiGatewayName: "ttv-ai-production",
      betterAuthUrl: "https://example.com",
      samAlertWebhookUrl: "https://sam.example.test/ingest",
    });
    expect(shared.vars.SAM_ALERT_WEBHOOK_URL).toBe(
      "https://sam.example.test/ingest"
    );

    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-55");
    const preview = createGeneratedWranglerConfig({
      workerName: "ttv-agent",
      containerAppName: "ttv-agent-ffmpegcontainer",
      d1Name: "ttv-db-agent",
      d1Id: "db-id",
      bucketName: "ttv-files-agent",
      queueName: "ttv-queue-agent",
      vectorizeIndexName: "ttv-vector-agent",
      aiGatewayName: "ttv-ai-agent",
      betterAuthUrl: "https://example.com",
      samAlertWebhookUrl: "https://sam.example.test/must-not-leak",
    });
    expect(preview.vars).not.toHaveProperty("SAM_ALERT_WEBHOOK_URL");
  });

  it("lets Wrangler disable workers.dev and preview routes for custom domains", () => {
    const config = createGeneratedWranglerConfig({
      workerName: "ttv-production",
      containerAppName: "ttv-production-ffmpegcontainer",
      d1Name: "ttv-db-production",
      d1Id: "db-id",
      bucketName: "ttv-files-production",
      queueName: "ttv-queue-production",
      vectorizeIndexName: "ttv-vector-production",
      aiGatewayName: "ttv-ai-production",
      primaryDomain: "example.com",
      betterAuthUrl: "https://example.com",
    });

    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
  });

  it("captures every invocation for isolated preview iteration", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-55");
    const config = createGeneratedWranglerConfig({
      workerName: "ttv-agent",
      containerAppName: "ttv-agent-ffmpegcontainer",
      d1Name: "ttv-db-agent",
      d1Id: "db-id",
      bucketName: "ttv-files-agent",
      queueName: "ttv-queue-agent",
      vectorizeIndexName: "ttv-vector-agent",
      aiGatewayName: "ttv-ai-agent",
      betterAuthUrl: "https://example.com",
    });

    expect(config.observability).toEqual({
      enabled: true,
      head_sampling_rate: 1,
    });
  });

  it("refuses agent bearer auth outside staging and isolated agent environments", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "production");
    vi.stubEnv("CLOUDFLARE_AGENT_AUTH_ENABLED", "true");

    expect(() =>
      createGeneratedWranglerConfig({
        workerName: "ttv-production",
        containerAppName: "ttv-production-ffmpegcontainer",
        d1Name: "ttv-db-production",
        d1Id: "db-id",
        bucketName: "ttv-files-production",
        queueName: "ttv-queue-production",
        vectorizeIndexName: "ttv-vector-production",
        aiGatewayName: "ttv-ai-production",
        betterAuthUrl: "https://example.com",
      })
    ).toThrow("allowed only in staging or agent-* environments");
  });

  it("sets explicit container app name so deploy and destroy share one contract", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-72");
    const context = deriveEnvironmentContext();
    const config = createGeneratedWranglerConfig({
      workerName: context.workerName,
      containerAppName: context.containerAppName,
      d1Name: context.d1Name,
      d1Id: "db-id",
      bucketName: context.bucketName,
      queueName: context.queueName,
      vectorizeIndexName: context.vectorizeIndexName,
      aiGatewayName: context.aiGatewayName,
      betterAuthUrl: "https://example.com",
    });
    expect(config.containers[0].name).toBe(
      "ttv-website-agent-pr-72-ffmpegcontainer"
    );
    expect(config.containers[0].name).toBe(context.containerAppName);
    expect(config.containers[0].instance_type).toBe("standard-2");
    expect(config.containers[0].max_instances).toBe(2);
  });

  it("deploys and destroys the same truncated name for overlong environments", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-" + "x".repeat(60));
    const context = deriveEnvironmentContext();
    const config = createGeneratedWranglerConfig({
      workerName: context.workerName,
      containerAppName: context.containerAppName,
      d1Name: context.d1Name,
      d1Id: "db-id",
      bucketName: context.bucketName,
      queueName: context.queueName,
      vectorizeIndexName: context.vectorizeIndexName,
      aiGatewayName: context.aiGatewayName,
      betterAuthUrl: "https://example.com",
    });
    expect(config.containers[0].name).toBe(context.containerAppName);
    expect(config.containers[0].name.length).toBeLessThanOrEqual(63);
  });
});

describe("queryD1Database", () => {
  it("uses the parameterized D1 query API", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), {
        status: 200,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      queryD1Database("db/id", "SELECT * FROM user WHERE id = ?", ["user-1"])
    ).resolves.toEqual([{ results: [] }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc-123/d1/database/db%2Fid/query"
    );
    expect(JSON.parse(init.body)).toEqual({
      sql: "SELECT * FROM user WHERE id = ?",
      params: ["user-1"],
    });
  });
});

describe("findD1DatabaseByName", () => {
  it("returns only an exact existing database without creating resources", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          result: [
            { uuid: "wrong-id", name: "ttv-website-db-production-copy" },
            { uuid: "database-id", name: "ttv-website-db-production" },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      findD1DatabaseByName("ttv-website-db-production")
    ).resolves.toEqual({
      uuid: "database-id",
      name: "ttv-website-db-production",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.method).toBe("GET");
  });
});

describe("ensureAiGateway", () => {
  it("returns the existing gateway without creating a new one", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: { id: "ttv-ai" } }), {
        status: 200,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await ensureAiGateway("ttv-ai");

    expect(result).toEqual({ id: "ttv-ai" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc-123/ai-gateway/gateways/ttv-ai"
    );
  });

  it("creates the gateway when it does not exist", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, result: { id: "ttv-ai" } }),
          { status: 200 }
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await ensureAiGateway("ttv-ai");

    expect(result).toEqual({ id: "ttv-ai" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [createUrl, createInit] = fetchMock.mock.calls[1];
    expect(createUrl).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc-123/ai-gateway/gateways"
    );
    expect(createInit.method).toBe("POST");
    expect(JSON.parse(createInit.body)).toMatchObject({
      id: "ttv-ai",
      collect_logs: true,
    });
  });
});

describe("listContainerApplications", () => {
  it("retrieves every page of container applications", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          result: [{ id: "app-1", name: "ttv-website-agent-one-ffmpegcontainer" }],
          result_info: { next_page_token: "next-page" },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          result: [{ id: "app-2", name: "ttv-website-agent-two-ffmpegcontainer" }],
          result_info: {},
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(listContainerApplications()).resolves.toEqual([
      { id: "app-1", name: "ttv-website-agent-one-ffmpegcontainer" },
      { id: "app-2", name: "ttv-website-agent-two-ffmpegcontainer" },
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/acc-123/containers/dash/applications?per_page=100",
      "https://api.cloudflare.com/client/v4/accounts/acc-123/containers/dash/applications?per_page=100&page_token=next-page",
    ]);
  });

  it("treats a missing container endpoint as an empty inventory", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 404 }))
    );

    await expect(listContainerApplications()).resolves.toEqual([]);
  });

  it("rejects malformed and cyclic pagination responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({ success: true, result: { id: "not-an-array" } })
      )
    );
    await expect(listContainerApplications()).rejects.toThrow(
      "Expected container application list to be an array"
    );

    const repeatedPage = Response.json({
      success: true,
      result: [],
      result_info: { next_page_token: "same-page" },
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(repeatedPage)
        .mockResolvedValueOnce(
          Response.json({
            success: true,
            result: [],
            result_info: { next_page_token: "same-page" },
          })
        )
    );
    await expect(listContainerApplications()).rejects.toThrow(
      "repeated container application page token"
    );
  });
});

describe("environment cleanup", () => {
  it("lists an R2 object page with its opaque pagination cursor", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        success: true,
        result: [{ key: "avatars/user one/photo.png" }],
        result_info: { cursor: "next/page", is_truncated: true },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      listR2BucketObjectsPage("ttv-files-agent-one", "previous/page")
    ).resolves.toEqual({
      objects: [{ key: "avatars/user one/photo.png" }],
      cursor: "next/page",
      isTruncated: true,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc-123/r2/buckets/ttv-files-agent-one/objects?per_page=1000&cursor=previous%2Fpage"
    );
  });

  it("reads Cloudflare's empty listing without result_info as a complete empty page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({ success: true, errors: [], messages: [], result: [] })
      )
    );
    await expect(
      listR2BucketObjectsPage("ttv-files-agent-one", undefined, {
        requireCompleteMetadata: true,
      })
    ).resolves.toEqual({ objects: [], cursor: undefined, isTruncated: false });
  });

  it("requires explicit completion metadata once a listing returns objects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({ success: true, result: [{ key: "a" }] })
      )
    );
    await expect(
      listR2BucketObjectsPage("ttv-files-agent-one", undefined, {
        requireCompleteMetadata: true,
      })
    ).rejects.toThrow("R2 listing completion metadata could not be verified.");
  });

  it("treats a missing R2 bucket as an absent object page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 404 }))
    );
    await expect(
      listR2BucketObjectsPage("ttv-files-agent-missing")
    ).resolves.toBeNull();
  });

  it("surfaces the R2 API operation and message when listing fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            success: false,
            errors: [{ message: "R2 control plane unavailable" }],
          },
          { status: 503 }
        )
      )
    );

    await expect(
      listR2BucketObjectsPage("ttv-files-agent-one")
    ).rejects.toThrow(
      "GET /r2/buckets/ttv-files-agent-one/objects?per_page=1000 failed: R2 control plane unavailable"
    );
  });

  it("deletes R2 object keys without encoding their path separators", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ success: true, result: { key: "avatar photo.png" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      deleteR2BucketObject(
        "ttv-files-agent-one",
        "avatars/user one/avatar photo.png"
      )
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/acc-123/r2/buckets/ttv-files-agent-one/objects/avatars/user%20one/avatar%20photo.png",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("deletes an existing AI gateway", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteAiGatewayByName("ttv-ai")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/acc-123/ai-gateway/gateways/ttv-ai",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("treats a missing AI gateway as already deleted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 404 }))
    );
    await expect(deleteAiGatewayByName("missing")).resolves.toBe(false);
  });

  it("removes a Worker's Queue consumer binding idempotently", async () => {
    const runner = vi.fn().mockResolvedValue({});
    await expect(
      removeQueueWorkerConsumer(
        "recordings",
        "recording-worker",
        runner
      )
    ).resolves.toBe(true);
    expect(runner).toHaveBeenCalledWith([
      "queues",
      "consumer",
      "worker",
      "remove",
      "recordings",
      "recording-worker",
    ]);

    const missingRunner = vi.fn().mockRejectedValue(new Error("not found"));
    await expect(
      removeQueueWorkerConsumer("missing", "worker", missingRunner)
    ).resolves.toBe(false);
  });

  it("recognizes Wrangler's exact queue consumer missing error", async () => {
    const wranglerRunner = vi.fn().mockRejectedValue(
      new Error(
        "npx wrangler queues consumer worker remove q w failed with exit code 1\n" +
          "No worker consumer 'w' exists for queue q"
      )
    );
    await expect(
      removeQueueWorkerConsumer("q", "w", wranglerRunner)
    ).resolves.toBe(false);

    const unauthorizedRunner = vi
      .fn()
      .mockRejectedValue(new Error("Unauthorized"));
    await expect(
      removeQueueWorkerConsumer("q", "w", unauthorizedRunner)
    ).rejects.toThrow("Unauthorized");

    const networkRunner = vi
      .fn()
      .mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(
      removeQueueWorkerConsumer("q", "w", networkRunner)
    ).rejects.toThrow("ECONNREFUSED");

    const otherNoExistsRunner = vi
      .fn()
      .mockRejectedValue(new Error("No producer exists for queue recordings"));
    await expect(
      removeQueueWorkerConsumer("recordings", "w", otherNoExistsRunner)
    ).rejects.toThrow("No producer exists");
  });

  it("deletes an existing queue without masking missing queues", async () => {
    const runner = vi.fn().mockResolvedValue({});
    await expect(deleteQueueByName("recordings", runner)).resolves.toBe(true);
    expect(runner.mock.calls).toEqual([
      [["queues", "info", "recordings"]],
      [["queues", "delete", "recordings"]],
    ]);

    const missingRunner = vi.fn().mockRejectedValue(new Error("not found"));
    await expect(deleteQueueByName("missing", missingRunner)).resolves.toBe(false);
    expect(missingRunner).toHaveBeenCalledTimes(1);

    const unauthorizedRunner = vi
      .fn()
      .mockRejectedValue(new Error("Unauthorized"));
    await expect(
      deleteQueueByName("recordings", unauthorizedRunner)
    ).rejects.toThrow("Unauthorized");
  });

  it("force-deletes an existing Vectorize index", async () => {
    const runner = vi.fn().mockResolvedValue({});
    await expect(
      deleteVectorizeIndexByName("transcripts", runner)
    ).resolves.toBe(true);
    expect(runner.mock.calls).toEqual([
      [["vectorize", "get", "transcripts"]],
      [["vectorize", "delete", "transcripts", "--force"]],
    ]);

    const missingRunner = vi
      .fn()
      .mockRejectedValue(new Error("Index does not exist"));
    await expect(
      deleteVectorizeIndexByName("missing", missingRunner)
    ).resolves.toBe(false);

    const deletedRunner = vi.fn().mockRejectedValue(
      new Error(
        'vectorize.index.deleted - Index name "deleted" [code: 3005]'
      )
    );
    await expect(
      deleteVectorizeIndexByName("deleted", deletedRunner)
    ).resolves.toBe(false);
  });

  it("deletes an exact-match container app by UUID", async () => {
    const validUuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
    const runner = vi.fn().mockResolvedValue({});
    const listApplications = vi.fn().mockResolvedValue([
      { id: validUuid, name: "ttv-website-staging-ffmpegcontainer" },
      {
        id: "f1e2d3c4-b5a6-7890-abcd-ef1234567890",
        name: "other-app-ffmpegcontainer",
      },
    ]);

    await expect(
      deleteContainerAppByName(
        "ttv-website-staging-ffmpegcontainer",
        runner,
        listApplications
      )
    ).resolves.toBe(true);
    expect(listApplications).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledWith(["containers", "delete", validUuid]);
  });

  it("treats no exact container match as already absent", async () => {
    const runner = vi.fn();
    const listApplications = vi
      .fn()
      .mockResolvedValue([
        { id: "uuid-1", name: "other-app-ffmpegcontainer" },
      ]);

    await expect(
      deleteContainerAppByName(
        "ttv-website-staging-ffmpegcontainer",
        runner,
        listApplications
      )
    ).resolves.toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("treats an empty container list as already absent", async () => {
    const runner = vi.fn();

    await expect(
      deleteContainerAppByName(
        "missing-app",
        runner,
        vi.fn().mockResolvedValue([])
      )
    ).resolves.toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("never uses substring or prefix matching for container deletion", async () => {
    const runner = vi.fn();
    const listApplications = vi.fn().mockResolvedValue([
      {
        id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        name: "ttv-website-agent-pr-72-ffmpegcontainer-extra",
      },
      {
        id: "f1e2d3c4-b5a6-7890-abcd-ef1234567890",
        name: "x-ttv-website-agent-pr-72-ffmpegcontainer",
      },
    ]);

    await expect(
      deleteContainerAppByName(
        "ttv-website-agent-pr-72-ffmpegcontainer",
        runner,
        listApplications
      )
    ).resolves.toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });

  it("rejects a non-UUID container id before calling delete", async () => {
    const malformedRunner = vi.fn();
    await expect(
      deleteContainerAppByName(
        "target-app",
        malformedRunner,
        vi
          .fn()
          .mockResolvedValue([{ id: "not-a-uuid", name: "target-app" }])
      )
    ).rejects.toThrow('has invalid id: "not-a-uuid"');
    expect(malformedRunner).not.toHaveBeenCalled();

    const numericRunner = vi.fn();
    await expect(
      deleteContainerAppByName(
        "target-app",
        numericRunner,
        vi.fn().mockResolvedValue([{ id: 12345, name: "target-app" }])
      )
    ).rejects.toThrow("has invalid id: 12345");
    expect(numericRunner).not.toHaveBeenCalled();

    const nullRunner = vi.fn();
    await expect(
      deleteContainerAppByName(
        "target-app",
        nullRunner,
        vi.fn().mockResolvedValue([{ id: null, name: "target-app" }])
      )
    ).rejects.toThrow("has invalid id: null");
    expect(nullRunner).not.toHaveBeenCalled();
  });
});

describe("getSecretBindings", () => {
  it("preserves the existing shared-environment auth secret fallback", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    const binding = getSecretBindings().find(
      ({ key }) => key === "BETTER_AUTH_SECRET"
    );
    expect(binding?.value).toHaveLength(64);
  });

  it("omits optional keys when no tokens are configured", () => {
    const keys = getSecretBindings().map((binding) => binding.key);
    expect(keys).toEqual([
      "BETTER_AUTH_SECRET",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
    ]);
  });

  it("includes AI_GATEWAY_API_KEY when CLOUDFLARE_AI_GATEWAY_TOKEN is set", () => {
    vi.stubEnv("CLOUDFLARE_AI_GATEWAY_TOKEN", "scoped-ai-token");
    const bindings = getSecretBindings();
    expect(bindings).toContainEqual({
      key: "AI_GATEWAY_API_KEY",
      value: "scoped-ai-token",
    });
  });

  it("includes CREDENTIALS_ENCRYPTION_KEY when the env var is set", () => {
    vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", "test-credential-key-base64==");
    const bindings = getSecretBindings();
    expect(bindings).toContainEqual({
      key: "CREDENTIALS_ENCRYPTION_KEY",
      value: "test-credential-key-base64==",
    });
  });

  it("includes the SAM alert token only for configured shared environments", () => {
    vi.stubEnv("SAM_ALERT_WEBHOOK_TOKEN", "sam_wh_scoped-token");
    expect(getSecretBindings()).toContainEqual({
      key: "SAM_ALERT_WEBHOOK_TOKEN",
      value: "sam_wh_scoped-token",
    });

    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-55");
    vi.stubEnv("AGENT_PREVIEW_SECRET", "p".repeat(32));
    expect(getSecretBindings()).not.toContainEqual(
      expect.objectContaining({ key: "SAM_ALERT_WEBHOOK_TOKEN" })
    );
  });

  it("derives a unique credential key for agent preview environments", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-55");
    vi.stubEnv("AGENT_PREVIEW_SECRET", "p".repeat(32));
    const bindings = getSecretBindings();
    const credBinding = bindings.find(
      ({ key }) => key === "CREDENTIALS_ENCRYPTION_KEY"
    );
    expect(credBinding).toBeDefined();
    const authBinding = bindings.find(
      ({ key }) => key === "BETTER_AUTH_SECRET"
    );
    expect(credBinding?.value).not.toBe(authBinding?.value);
  });

  it("uses preview-only derived auth and disables OAuth in agent environments", () => {
    vi.stubEnv("CLOUDFLARE_ENVIRONMENT_NAME", "agent-pr-55");
    vi.stubEnv("AGENT_PREVIEW_SECRET", "p".repeat(32));
    vi.stubEnv("BETTER_AUTH_SECRET", "shared-secret-must-not-be-used");
    vi.stubEnv("GITHUB_CLIENT_ID", "real-client-must-not-be-used");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "real-secret-must-not-be-used");

    const bindings = getSecretBindings();
    expect(bindings).toContainEqual({
      key: "GITHUB_CLIENT_ID",
      value: "agent-preview-oauth-disabled",
    });
    expect(bindings).toContainEqual({
      key: "GITHUB_CLIENT_SECRET",
      value: "agent-preview-oauth-disabled",
    });
    expect(
      bindings.find(({ key }) => key === "BETTER_AUTH_SECRET")?.value
    ).toHaveLength(64);
    expect(JSON.stringify(bindings)).not.toContain(
      "shared-secret-must-not-be-used"
    );
    expect(JSON.stringify(bindings)).not.toContain(
      "real-secret-must-not-be-used"
    );
  });
});

describe("container capacity", () => {
  it("keeps one slot of rollout headroom above the one running recording, and wrangler.jsonc agrees", async () => {
    const { CONTAINER_MAX_INSTANCES } = await import("./lib.mjs");
    expect(CONTAINER_MAX_INSTANCES).toBe(2);
    const { readFileSync } = await import("node:fs");
    const wrangler = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8");
    expect(wrangler).toMatch(new RegExp(`"max_instances": ${CONTAINER_MAX_INSTANCES}\\b`));
  });
});
