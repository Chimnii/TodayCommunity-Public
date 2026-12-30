import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  GITHUB_API_VERSION,
  RUN_LIST_PAGE_SIZE,
  SCHEDULES,
  STALE_QUEUED_RUN_MS,
  ScheduledDispatchError,
  default as worker,
  decideDispatch,
  dispatchScheduledWorkflow,
  workflowForCron,
} from "../scheduler/src/index.mjs";

const NOW = Date.parse("2026-07-20T00:20:00Z");
const UNQUEUED_CANCEL_CONFLICT_MESSAGE =
  "Cannot cancel a workflow run that has not been queued yet.";
const ENV = Object.freeze({
  GITHUB_DISPATCH_TOKEN: "test-token",
  GITHUB_OWNER: "Chimnii",
  GITHUB_REPOSITORY: "TodayCommunity-Public",
  GITHUB_REF: "main",
});
const WRANGLER_CONFIG = JSON.parse(
  await readFile(new URL("../scheduler/wrangler.jsonc", import.meta.url), "utf8")
);

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function noContentResponse() {
  return new Response(null, { status: 204 });
}

test("cron strings map to the intended workflows", () => {
  assert.deepEqual(workflowForCron("7,22,37,52 * * * *"), {
    kind: "hot",
    workflow: "scan-dcinside.yml",
    destinations: ["dcinside", "fmkorea"],
  });
  assert.deepEqual(workflowForCron("56 */6 * * *"), {
    kind: "backfill",
    workflow: "scan-dcinside-backfill.yml",
    destinations: ["dcinside"],
  });
  assert.deepEqual(workflowForCron("17 * * * *"), {
    kind: "game-news",
    workflow: "scan-game-news.yml",
    destinations: ["game-news"],
  });
  assert.deepEqual(workflowForCron("43 * * * *"), {
    kind: "ai-practice",
    workflow: "scan-ai-practice.yml",
    destinations: ["ai-practice"],
  });
  assert.throws(
    () => workflowForCron("0 * * * *"),
    /Unsupported scheduler cron/,
  );
});

test("deployed Cron triggers exactly match the supported schedules", () => {
  assert.deepEqual(
    [...WRANGLER_CONFIG.triggers.crons].sort(),
    Object.keys(SCHEDULES).sort()
  );
  assert.equal(WRANGLER_CONFIG.vars.GAME_NEWS_DISPATCH_ENABLED, "1");
  assert.equal(
    WRANGLER_CONFIG.vars.GAME_NEWS_GITHUB_REPOSITORY,
    "TodayCommunity",
  );
  assert.ok(WRANGLER_CONFIG.triggers.crons.includes("17 * * * *"));
  assert.ok(["0", "1"].includes(WRANGLER_CONFIG.vars.AI_PRACTICE_DISPATCH_ENABLED));
  assert.equal(WRANGLER_CONFIG.vars.AI_PRACTICE_GITHUB_REPOSITORY, "TodayCommunity");
  assert.ok(WRANGLER_CONFIG.triggers.crons.includes("43 * * * *"));
});

test("production dispatches both DC modes to private Chrome without duplicating public jobs", async () => {
  const env = { ...WRANGLER_CONFIG.vars, GITHUB_DISPATCH_TOKEN: ENV.GITHUB_DISPATCH_TOKEN };
  const sent = [];
  for (const cron of ["7,22,37,52 * * * *", "56 */6 * * *"]) {
    await dispatchScheduledWorkflow({
      cron, env, now: () => NOW,
      fetchImpl: async (url, options) => {
        assert.ok(url.startsWith("https://api.github.com/repos/Chimnii/TodayCommunity/actions/"));
        if (options.method === "GET") return jsonResponse({ workflow_runs: [] });
        sent.push(new URL(url).pathname.split("/").at(-2));
        assert.equal(JSON.parse(options.body).ref, "main");
        return noContentResponse();
      },
    });
  }
  assert.deepEqual(sent.sort(), ["scan-dcinside-backfill.yml", "scan-dcinside.yml", "scan-fmkorea.yml"]);
});

test("AI hourly opportunity is disabled until its explicit enable flag is set", async () => {
  for (const flag of [undefined, "0"]) {
    const result = await dispatchScheduledWorkflow({
      cron: "43 * * * *",
      env: { ...ENV, AI_PRACTICE_DISPATCH_ENABLED: flag },
      now: () => NOW,
      fetchImpl: () => { throw new Error("disabled AI must not contact GitHub"); },
    });
    assert.deepEqual(result, { status: "completed", kind: "ai-practice", destinations: [] });
  }
});

test("AI queues independently behind game news and requests its persisted due gate", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "43 * * * *",
    env: { ...ENV, AI_PRACTICE_DISPATCH_ENABLED: "1", AI_PRACTICE_GITHUB_REPOSITORY: "TodayCommunity" },
    now: () => NOW,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1 ? jsonResponse({ workflow_runs: [{
        id: 201, event: "workflow_dispatch", status: "in_progress", head_branch: "main",
        path: ".github/workflows/scan-game-news.yml", created_at: "2026-07-20T00:17:00Z",
      }] }) : noContentResponse();
    },
  });
  assert.equal(result.destinations[0].status, "dispatched");
  assert.equal(calls.length, 2, "do not cancel a game-news run");
  assert.match(calls[0].url, /\/actions\/workflows\/scan-ai-practice\.yml\/runs\?/);
  assert.match(calls[1].url, /\/scan-ai-practice\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    ref: "main", inputs: {
      dispatched_at: new Date(NOW).toISOString(), persist: "true", scheduled: "true", max_items: "18",
    },
  });
});

test("AI never replaces or cancels its own active or stale queued run", async () => {
  for (const status of ["in_progress", "queued"]) {
    let calls = 0;
    const result = await dispatchScheduledWorkflow({
      cron: "43 * * * *",
      env: { ...ENV, AI_PRACTICE_DISPATCH_ENABLED: "1", AI_PRACTICE_GITHUB_REPOSITORY: "TodayCommunity" },
      now: () => NOW,
      fetchImpl: async (_url, options) => {
        calls += 1;
        assert.equal(options.method, "GET");
        return jsonResponse({ workflow_runs: [{
          id: 202, event: "workflow_dispatch", status, head_branch: "main",
          path: ".github/workflows/scan-ai-practice.yml", created_at: "2026-07-19T00:00:00Z",
        }] });
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.destinations[0].status, "skipped");
    assert.equal(result.destinations[0].reason, "managed_workflow_active");
  }
});

test("AI dispatches after a recently completed manual validation and leaves due checks to D1", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "43 * * * *",
    env: { ...ENV, AI_PRACTICE_DISPATCH_ENABLED: "1", AI_PRACTICE_GITHUB_REPOSITORY: "TodayCommunity" },
    now: () => NOW,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1 ? jsonResponse({ workflow_runs: [{
        id: 204, event: "workflow_dispatch", status: "completed", conclusion: "success", head_branch: "main",
        path: ".github/workflows/scan-ai-practice.yml", created_at: "2026-07-20T00:15:00Z",
      }] }) : noContentResponse();
    },
  });
  assert.equal(result.destinations[0].status, "dispatched");
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].options.body).inputs.scheduled, "true");
});

test("AI still protects recent active and queued runs without dispatch or cancellation", async () => {
  for (const status of ["in_progress", "queued"]) {
    let calls = 0;
    const result = await dispatchScheduledWorkflow({
      cron: "43 * * * *",
      env: { ...ENV, AI_PRACTICE_DISPATCH_ENABLED: "1", AI_PRACTICE_GITHUB_REPOSITORY: "TodayCommunity" },
      now: () => NOW,
      fetchImpl: async (_url, options) => {
        calls += 1;
        assert.equal(options.method, "GET");
        return jsonResponse({ workflow_runs: [{
          id: 205, event: "workflow_dispatch", status, head_branch: "main",
          path: ".github/workflows/scan-ai-practice.yml", created_at: "2026-07-20T00:15:00Z",
        }] });
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.destinations[0].status, "skipped");
    assert.equal(result.destinations[0].reason, "recent_same_workflow_dispatch");
  }
});

test("recently completed game-news runs retain the existing ten-minute duplicate guard", async () => {
  let calls = 0;
  const result = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: { ...ENV, GAME_NEWS_DISPATCH_ENABLED: "1", GAME_NEWS_GITHUB_REPOSITORY: "TodayCommunity" },
    now: () => NOW,
    fetchImpl: async (_url, options) => {
      calls += 1;
      assert.equal(options.method, "GET");
      return jsonResponse({ workflow_runs: [{
        id: 206, event: "workflow_dispatch", status: "completed", conclusion: "success", head_branch: "main",
        path: ".github/workflows/scan-game-news.yml", created_at: "2026-07-20T00:15:00Z",
      }] });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.destinations[0].status, "skipped");
  assert.equal(result.destinations[0].reason, "recent_same_workflow_dispatch");
});

test("game-news hourly dispatch is preserved while AI owns the shared runner", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: { ...ENV, GAME_NEWS_DISPATCH_ENABLED: "1", GAME_NEWS_GITHUB_REPOSITORY: "TodayCommunity" },
    now: () => NOW,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1 ? jsonResponse({ workflow_runs: [{
        id: 203, event: "workflow_dispatch", status: "in_progress", head_branch: "main",
        path: ".github/workflows/scan-ai-practice.yml", created_at: "2026-07-20T00:10:00Z",
      }] }) : noContentResponse();
    },
  });
  assert.equal(result.destinations[0].status, "dispatched");
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /scan-game-news\.yml\/dispatches$/);
});

test("invalid AI enable flags fail closed without GitHub calls", async () => {
  await assert.rejects(dispatchScheduledWorkflow({
    cron: "43 * * * *", env: { ...ENV, AI_PRACTICE_DISPATCH_ENABLED: "yes" },
    now: () => NOW,
    fetchImpl: () => { throw new Error("invalid configuration must not contact GitHub"); },
  }), error => {
    assert.equal(error.kind, "ai-practice");
    assert.match(error.destinations[0].error, /AI_PRACTICE_DISPATCH_ENABLED must be either 0 or 1/);
    return true;
  });
});

test("Worker exposes only the scheduled handler", () => {
  assert.deepEqual(Object.keys(worker).sort(), ["scheduled"]);
  assert.equal(worker.fetch, undefined);
});

test("an eligible Hot cron dispatches the workflow with hardened GitHub headers", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1
      ? jsonResponse({ workflow_runs: [] })
      : noContentResponse();
  };

  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: ENV,
    fetchImpl,
    now: () => NOW,
  });

  assert.deepEqual(result, {
    status: "completed",
    kind: "hot",
    destinations: [
      {
        destination: "dcinside",
        repository: "TodayCommunity-Public",
        status: "dispatched",
        kind: "hot",
        workflow: "scan-dcinside.yml",
        ref: "main",
      },
    ],
  });
  assert.equal(calls.length, 2);
  const runsUrl = new URL(calls[0].url);
  assert.match(runsUrl.pathname, /\/actions\/runs$/);
  assert.equal(runsUrl.searchParams.get("per_page"), String(RUN_LIST_PAGE_SIZE));
  assert.equal(runsUrl.searchParams.get("event"), "workflow_dispatch");
  assert.equal(runsUrl.searchParams.get("branch"), "main");
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "POST");
  assert.match(
    calls[1].url,
    /\/actions\/workflows\/scan-dcinside\.yml\/dispatches$/,
  );
  assert.equal(calls[1].options.headers.Accept, "application/vnd.github+json");
  assert.equal(
    calls[1].options.headers["X-GitHub-Api-Version"],
    GITHUB_API_VERSION,
  );
  assert.equal(
    calls[1].options.headers["User-Agent"],
    "TodayCommunity-Cloudflare-Scheduler",
  );
  assert.equal(calls[1].options.headers.Authorization, "Bearer test-token");
  assert.deepEqual(JSON.parse(calls[1].options.body), { ref: "main" });
});

test("a recently completed dispatch of the same workflow suppresses a duplicate", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({
      workflow_runs: [
        {
          id: 101,
          event: "workflow_dispatch",
          status: "completed",
          head_branch: "main",
          path: ".github/workflows/scan-dcinside.yml",
          created_at: "2026-07-20T00:15:00Z",
        },
      ],
    });
  };

  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: ENV,
    fetchImpl,
    now: () => NOW,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(result, {
    status: "completed",
    kind: "hot",
    destinations: [
      {
        destination: "dcinside",
        repository: "TodayCommunity-Public",
        status: "skipped",
        kind: "hot",
        workflow: "scan-dcinside.yml",
        reason: "recent_same_workflow_dispatch",
        runId: 101,
      },
    ],
  });
});

test("FM dispatch is opt-in and disabled mode needs no private repository binding", async () => {
  const env = { ...ENV };
  delete env.FM_GITHUB_REPOSITORY;
  let nowCalls = 0;
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return options.method === "GET"
      ? jsonResponse({ workflow_runs: [] })
      : noContentResponse();
  };

  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env,
    fetchImpl,
    now: () => {
      nowCalls += 1;
      return NOW;
    },
  });

  assert.equal(nowCalls, 1);
  assert.equal(result.destinations.length, 1);
  assert.equal(result.destinations[0].destination, "dcinside");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => url.includes("TodayCommunity-Public")));
});

test("enabled Hot dispatches public DC and private FM independently with one captured timestamp", async () => {
  const env = {
    ...ENV,
    FM_DISPATCH_ENABLED: "1",
    FM_GITHUB_REPOSITORY: "TodayCommunity",
  };
  let nowCalls = 0;
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return options.method === "GET"
      ? jsonResponse({ workflow_runs: [] })
      : noContentResponse();
  };

  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env,
    fetchImpl,
    now: () => {
      nowCalls += 1;
      return NOW;
    },
  });

  assert.equal(nowCalls, 1);
  assert.deepEqual(
    result.destinations.map(({ destination, status }) => ({
      destination,
      status,
    })),
    [
      { destination: "dcinside", status: "dispatched" },
      { destination: "fmkorea", status: "dispatched" },
    ],
  );
  assert.equal(calls.length, 4);

  const publicPost = calls.find(
    ({ url, options }) =>
      options.method === "POST" && url.includes("TodayCommunity-Public"),
  );
  const fmPost = calls.find(
    ({ url, options }) =>
      options.method === "POST" &&
      url.includes("/TodayCommunity/") &&
      !url.includes("TodayCommunity-Public"),
  );
  assert.ok(publicPost);
  assert.ok(fmPost);
  assert.deepEqual(JSON.parse(publicPost.options.body), { ref: "main" });
  assert.deepEqual(JSON.parse(fmPost.options.body), {
    ref: "main",
    inputs: {
      dispatched_at: "2026-07-20T00:20:00.000Z",
      persist: "true",
      max_pages_per_target: "0",
    },
  });
  assert.match(fmPost.url, /scan-fmkorea\.yml\/dispatches$/);
  assert.equal(
    fmPost.options.headers.Authorization,
    publicPost.options.headers.Authorization,
  );
});

test("Backfill remains public-only even when FM dispatch is enabled", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "56 */6 * * *",
    env: { ...ENV, FM_DISPATCH_ENABLED: "1" },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return options.method === "GET"
        ? jsonResponse({ workflow_runs: [] })
        : noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(result.destinations.length, 1);
  assert.equal(result.destinations[0].workflow, "scan-dcinside-backfill.yml");
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => url.includes("TodayCommunity-Public")));
});

test("game-news cron is disabled when its flag is absent", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      throw new Error("disabled game-news dispatch must not call GitHub");
    },
    now: () => NOW,
  });

  assert.deepEqual(result, {
    status: "completed",
    kind: "game-news",
    destinations: [],
  });
  assert.equal(calls.length, 0);
});

test("enabled game-news cron dispatches only its private workflow with persistent inputs", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: {
      ...ENV,
      GAME_NEWS_DISPATCH_ENABLED: "1",
      GAME_NEWS_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return options.method === "GET"
        ? jsonResponse({ workflow_runs: [] })
        : noContentResponse();
    },
    now: () => NOW,
  });

  assert.deepEqual(result, {
    status: "completed",
    kind: "game-news",
    destinations: [
      {
        destination: "game-news",
        repository: "TodayCommunity",
        status: "dispatched",
        kind: "game-news",
        workflow: "scan-game-news.yml",
        ref: "main",
      },
    ],
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => !url.includes("TodayCommunity-Public")));
  assert.match(calls[1].url, /scan-game-news\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    ref: "main",
    inputs: {
      dispatched_at: "2026-07-20T00:20:00.000Z",
      persist: "true",
    },
  });
});

test("FM and game-news managed runs remain independent in the same private repository", async () => {
  const gameCalls = [];
  const gameResult = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: {
      ...ENV,
      GAME_NEWS_DISPATCH_ENABLED: "1",
      GAME_NEWS_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      gameCalls.push({ url, options });
      return options.method === "GET"
        ? jsonResponse({
            workflow_runs: [
              {
                id: 601,
                event: "workflow_dispatch",
                status: "in_progress",
                head_branch: "main",
                path: ".github/workflows/scan-fmkorea.yml",
                created_at: "2026-07-20T00:15:00Z",
              },
            ],
          })
        : noContentResponse();
    },
    now: () => NOW,
  });
  assert.equal(gameResult.destinations[0].status, "dispatched");
  assert.equal(
    gameCalls.filter(({ options }) => options.method === "POST").length,
    1,
  );

  const hotCalls = [];
  const hotResult = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: {
      ...ENV,
      FM_DISPATCH_ENABLED: "1",
      FM_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      hotCalls.push({ url, options });
      if (options.method === "POST") {
        return noContentResponse();
      }
      if (url.includes("TodayCommunity-Public")) {
        return jsonResponse({ workflow_runs: [] });
      }
      return jsonResponse({
        workflow_runs: [
          {
            id: 602,
            event: "workflow_dispatch",
            status: "queued",
            head_branch: "main",
            path: ".github/workflows/scan-game-news.yml",
            created_at: "2026-07-20T00:15:00Z",
          },
        ],
      });
    },
    now: () => NOW,
  });
  assert.equal(hotResult.destinations[0].status, "dispatched");
  assert.equal(hotResult.destinations[1].status, "dispatched");
});

test("a fresh queued game-news run suppresses only a new game-news dispatch", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: {
      ...ENV,
      GAME_NEWS_DISPATCH_ENABLED: "1",
      GAME_NEWS_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return jsonResponse({
        workflow_runs: [
          {
            id: 603,
            event: "workflow_dispatch",
            status: "queued",
            head_branch: "main",
            path: ".github/workflows/scan-game-news.yml",
            created_at: "2026-07-20T00:00:00Z",
          },
        ],
      });
    },
    now: () => NOW,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(result.destinations[0], {
    destination: "game-news",
    repository: "TodayCommunity",
    status: "skipped",
    kind: "game-news",
    workflow: "scan-game-news.yml",
    reason: "managed_workflow_active",
    runId: 603,
  });
});

test("a stale queued run is canceled before its replacement is dispatched", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: ENV,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return jsonResponse({
          workflow_runs: [
            {
              id: 704,
              event: "workflow_dispatch",
              status: "queued",
              head_branch: "main",
              path: ".github/workflows/scan-dcinside.yml",
              created_at: new Date(NOW - STALE_QUEUED_RUN_MS).toISOString(),
            },
          ],
        });
      }
      if (url.endsWith("/actions/runs/704/cancel")) {
        return new Response(null, { status: 202 });
      }
      return noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(calls.length, 3);
  assert.equal(calls[1].options.method, "POST");
  assert.match(calls[1].url, /\/actions\/runs\/704\/cancel$/);
  assert.equal(calls[2].options.method, "POST");
  assert.match(calls[2].url, /scan-dcinside\.yml\/dispatches$/);
  assert.deepEqual(result.destinations[0], {
    destination: "dcinside",
    repository: "TodayCommunity-Public",
    status: "replaced_stale_queued",
    kind: "hot",
    workflow: "scan-dcinside.yml",
    ref: "main",
    reason: "stale_queued_run",
    canceledRunIds: [704],
  });
});

test("a failed stale-run cancellation does not create a replacement", async () => {
  const calls = [];
  await assert.rejects(
    dispatchScheduledWorkflow({
      cron: "7,22,37,52 * * * *",
      env: ENV,
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (options.method === "GET") {
          return jsonResponse({
            workflow_runs: [
              {
                id: 705,
                event: "workflow_dispatch",
                status: "queued",
                head_branch: "main",
                path: ".github/workflows/scan-dcinside.yml",
                created_at: "2026-07-19T00:00:00Z",
              },
            ],
          });
        }
        return new Response("cancel unavailable", { status: 500 });
      },
      now: () => NOW,
    }),
    ScheduledDispatchError,
  );

  assert.equal(calls.length, 3);
  assert.match(calls[1].url, /\/actions\/runs\/705\/cancel$/);
  assert.match(calls[2].url, /\/actions\/runs\/705\/force-cancel$/);
  assert.ok(calls.every(({ url }) => !url.includes("/actions/workflows/")));
});

test("a non-server cancellation failure stays fail-closed", async () => {
  const calls = [];
  await assert.rejects(
    dispatchScheduledWorkflow({
      cron: "7,22,37,52 * * * *",
      env: ENV,
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (options.method === "GET") {
          return jsonResponse({
            workflow_runs: [
              {
                id: 708,
                event: "workflow_dispatch",
                status: "queued",
                head_branch: "main",
                path: ".github/workflows/scan-dcinside.yml",
                created_at: "2026-07-19T00:00:00Z",
              },
            ],
          });
        }
        return new Response("cancel conflict", { status: 409 });
      },
      now: () => NOW,
    }),
    ScheduledDispatchError,
  );

  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/actions\/runs\/708\/cancel$/);
  assert.ok(calls.every(({ url }) => !url.includes("/force-cancel")));
  assert.ok(calls.every(({ url }) => !url.includes("/actions/workflows/")));
});

test("an exact not-yet-queued conflict dispatches around the orphaned run", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: ENV,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return jsonResponse({
          workflow_runs: [
            {
              id: 709,
              event: "workflow_dispatch",
              status: "queued",
              head_branch: "main",
              path: ".github/workflows/scan-dcinside.yml",
              created_at: "2026-07-19T00:00:00Z",
            },
          ],
        });
      }
      if (
        url.endsWith("/actions/runs/709/cancel") ||
        url.endsWith("/actions/runs/709/force-cancel")
      ) {
        return jsonResponse(
          { message: UNQUEUED_CANCEL_CONFLICT_MESSAGE },
          409,
        );
      }
      return noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(calls.length, 4);
  assert.match(calls[1].url, /\/actions\/runs\/709\/cancel$/);
  assert.match(calls[2].url, /\/actions\/runs\/709\/force-cancel$/);
  assert.match(calls[3].url, /scan-dcinside\.yml\/dispatches$/);
  assert.deepEqual(result.destinations[0], {
    destination: "dcinside",
    repository: "TodayCommunity-Public",
    status: "dispatched_with_uncanceled_stale_queued",
    kind: "hot",
    workflow: "scan-dcinside.yml",
    ref: "main",
    reason: "stale_queued_run",
    canceledRunIds: [],
    uncanceledRunIds: [709],
  });
});

test("a cancel server failure uses force-cancel before replacement", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: ENV,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return jsonResponse({
          workflow_runs: [
            {
              id: 706,
              event: "workflow_dispatch",
              status: "queued",
              head_branch: "main",
              path: ".github/workflows/scan-dcinside.yml",
              created_at: "2026-07-19T00:00:00Z",
            },
          ],
        });
      }
      if (url.endsWith("/actions/runs/706/cancel")) {
        return new Response("cancel unavailable", { status: 500 });
      }
      if (url.endsWith("/actions/runs/706/force-cancel")) {
        return new Response(null, { status: 202 });
      }
      return noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(calls.length, 4);
  assert.match(calls[1].url, /\/actions\/runs\/706\/cancel$/);
  assert.match(calls[2].url, /\/actions\/runs\/706\/force-cancel$/);
  assert.match(calls[3].url, /scan-dcinside\.yml\/dispatches$/);
  assert.deepEqual(result.destinations[0], {
    destination: "dcinside",
    repository: "TodayCommunity-Public",
    status: "replaced_stale_queued",
    kind: "hot",
    workflow: "scan-dcinside.yml",
    ref: "main",
    reason: "stale_queued_run",
    canceledRunIds: [706],
    forceCanceledRunIds: [706],
  });
});

test("game news dispatches around a stale run when both cancel APIs return 5xx", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "17 * * * *",
    env: {
      ...ENV,
      GAME_NEWS_DISPATCH_ENABLED: "1",
      GAME_NEWS_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET") {
        return jsonResponse({
          workflow_runs: [
            {
              id: 707,
              event: "workflow_dispatch",
              status: "queued",
              head_branch: "main",
              path: ".github/workflows/scan-game-news.yml",
              created_at: "2026-07-19T00:00:00Z",
            },
          ],
        });
      }
      if (
        url.endsWith("/actions/runs/707/cancel") ||
        url.endsWith("/actions/runs/707/force-cancel")
      ) {
        return new Response("cancel unavailable", { status: 500 });
      }
      return noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(calls.length, 4);
  assert.match(calls[1].url, /\/actions\/runs\/707\/cancel$/);
  assert.match(calls[2].url, /\/actions\/runs\/707\/force-cancel$/);
  assert.match(calls[3].url, /scan-game-news\.yml\/dispatches$/);
  assert.deepEqual(JSON.parse(calls[3].options.body), {
    ref: "main",
    inputs: {
      dispatched_at: new Date(NOW).toISOString(),
      persist: "true",
    },
  });
  assert.deepEqual(result.destinations[0], {
    destination: "game-news",
    repository: "TodayCommunity",
    status: "dispatched_with_uncanceled_stale_queued",
    kind: "game-news",
    workflow: "scan-game-news.yml",
    ref: "main",
    reason: "stale_queued_run",
    canceledRunIds: [],
    uncanceledRunIds: [707],
  });
});

test("FM dispatches around server-side cancel failures using its freshness gate", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: {
      ...ENV,
      FM_DISPATCH_ENABLED: "1",
      FM_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "GET" && url.includes("TodayCommunity-Public")) {
        return jsonResponse({
          workflow_runs: [
            {
              id: 710,
              event: "workflow_dispatch",
              status: "completed",
              head_branch: "main",
              path: ".github/workflows/scan-dcinside.yml",
              created_at: new Date(NOW - 60_000).toISOString(),
            },
          ],
        });
      }
      if (options.method === "GET") {
        return jsonResponse({
          workflow_runs: [
            {
              id: 711,
              event: "workflow_dispatch",
              status: "queued",
              head_branch: "main",
              path: ".github/workflows/scan-fmkorea.yml",
              created_at: "2026-07-19T00:00:00Z",
            },
          ],
        });
      }
      if (
        url.endsWith("/actions/runs/711/cancel") ||
        url.endsWith("/actions/runs/711/force-cancel")
      ) {
        return new Response("cancel unavailable", { status: 500 });
      }
      return noContentResponse();
    },
    now: () => NOW,
  });

  const fmResult = result.destinations.find(
    ({ destination }) => destination === "fmkorea",
  );
  assert.deepEqual(fmResult, {
    destination: "fmkorea",
    repository: "TodayCommunity",
    status: "dispatched_with_uncanceled_stale_queued",
    kind: "hot",
    workflow: "scan-fmkorea.yml",
    ref: "main",
    reason: "stale_queued_run",
    canceledRunIds: [],
    uncanceledRunIds: [711],
  });
  assert.ok(calls.some(({ url }) => url.endsWith("/actions/runs/711/cancel")));
  assert.ok(
    calls.some(({ url }) => url.endsWith("/actions/runs/711/force-cancel")),
  );
  assert.ok(calls.some(({ url }) => /scan-fmkorea\.yml\/dispatches$/.test(url)));
});

test("a fresh queued FM run does not suppress an eligible public DC dispatch", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: {
      ...ENV,
      FM_DISPATCH_ENABLED: "1",
      FM_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "POST") {
        return noContentResponse();
      }
      if (url.includes("TodayCommunity-Public")) {
        return jsonResponse({ workflow_runs: [] });
      }
      return jsonResponse({
        workflow_runs: [
          {
            id: 404,
            event: "workflow_dispatch",
            status: "queued",
            head_branch: "main",
            path: ".github/workflows/scan-fmkorea.yml",
            created_at: "2026-07-20T00:00:00Z",
          },
        ],
      });
    },
    now: () => NOW,
  });

  assert.deepEqual(
    result.destinations.map(({ destination, status, reason }) => ({
      destination,
      status,
      reason,
    })),
    [
      { destination: "dcinside", status: "dispatched", reason: undefined },
      {
        destination: "fmkorea",
        status: "skipped",
        reason: "managed_workflow_active",
      },
    ],
  );
  assert.equal(
    calls.filter(({ options }) => options.method === "POST").length,
    1,
  );
  assert.ok(
    calls.some(
      ({ url, options }) =>
        options.method === "POST" && url.includes("TodayCommunity-Public"),
    ),
  );
});

test("a recent completed FM dispatch suppresses only the FM lane", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: {
      ...ENV,
      FM_DISPATCH_ENABLED: "1",
      FM_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "POST") {
        return noContentResponse();
      }
      if (url.includes("TodayCommunity-Public")) {
        return jsonResponse({ workflow_runs: [] });
      }
      return jsonResponse({
        workflow_runs: [
          {
            id: 454,
            event: "workflow_dispatch",
            status: "completed",
            head_branch: "main",
            path: ".github/workflows/scan-fmkorea.yml",
            created_at: "2026-07-20T00:15:00Z",
          },
        ],
      });
    },
    now: () => NOW,
  });

  assert.equal(result.destinations[0].status, "dispatched");
  assert.equal(result.destinations[1].status, "skipped");
  assert.equal(
    result.destinations[1].reason,
    "recent_same_workflow_dispatch",
  );
  assert.ok(
    calls.some(
      ({ url, options }) =>
        options.method === "POST" && url.includes("TodayCommunity-Public"),
    ),
  );
});

test("a public active run does not suppress an eligible private FM dispatch", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "7,22,37,52 * * * *",
    env: {
      ...ENV,
      FM_DISPATCH_ENABLED: "1",
      FM_GITHUB_REPOSITORY: "TodayCommunity",
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "POST") {
        return noContentResponse();
      }
      if (!url.includes("TodayCommunity-Public")) {
        return jsonResponse({ workflow_runs: [] });
      }
      return jsonResponse({
        workflow_runs: [
          {
            id: 505,
          event: "schedule",
          status: "in_progress",
          path: ".github/workflows/scan-dcinside-backfill.yml",
          created_at: "2026-07-19T00:00:00Z",
          },
        ],
      });
    },
    now: () => NOW,
  });

  assert.equal(result.destinations[0].status, "skipped");
  assert.equal(result.destinations[1].status, "dispatched");
  assert.ok(
    calls.some(
      ({ url, options }) =>
        options.method === "POST" &&
        url.includes("/TodayCommunity/") &&
        !url.includes("TodayCommunity-Public"),
    ),
  );
});

test("one DC Hot can wait behind its running finalizer without canceling it", async () => {
  const cron = "7,22,37,52 * * * *";
  const finalizer = {
    id: 205, status: "in_progress", event: "workflow_dispatch", head_branch: "main",
    created_at: "2026-07-20T00:09:00Z", path: ".github/workflows/scan-dcinside-backfill.yml",
  };
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron, env: ENV, now: () => NOW,
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method });
      return options.method === "GET" ? jsonResponse({ workflow_runs: [finalizer] }) : noContentResponse();
    },
  });
  assert.deepEqual(calls.map(row => row.method), ["GET", "POST"]);
  assert.ok(calls[1].url.endsWith("/workflows/scan-dcinside.yml/dispatches"));
  assert.equal(result.destinations[0].status, "dispatched");
  assert.equal(result.destinations[0].reason, "wait_for_finalizer");

  const hot = { ...finalizer, id: 206, path: ".github/workflows/scan-dcinside.yml", status: "pending" };
  for (const runs of [
    [finalizer, hot], [hot, finalizer],
    [finalizer, { ...hot, status: "queued" }],
    [finalizer, { ...hot, status: "in_progress" }],
    [finalizer, { ...hot, status: "completed", created_at: "2026-07-20T00:19:00Z" }],
    [{ ...finalizer, head_branch: "other" }],
    [{ ...finalizer, status: "queued" }],
    [{ ...finalizer, status: "waiting" }],
    [{ ...finalizer, status: "pending" }],
    [{ ...finalizer, event: "schedule" }],
    [{ ...finalizer, head_branch: undefined }],
  ]) {
    assert.equal(decideDispatch({ runs, schedule: SCHEDULES[cron], ref: "main", nowMs: NOW }).action, "skip");
  }
});

test("Hot skips when another active workflow has no confirmed dispatch and branch", () => {
  const schedule = SCHEDULES["7,22,37,52 * * * *"];
  const decision = decideDispatch({
    runs: [
      {
        id: 202,
        event: "schedule",
        status: "in_progress",
        path: ".github/workflows/scan-dcinside-backfill.yml",
      },
    ],
    schedule: { kind: schedule.kind, workflow: schedule.workflow },
    ref: "main",
    nowMs: NOW,
  });

  assert.deepEqual(decision, {
    action: "skip",
    reason: "managed_workflow_active",
    runId: 202,
  });
});

test("a stale queued run on another ref is never canceled", () => {
  const schedule = SCHEDULES["7,22,37,52 * * * *"];
  const decision = decideDispatch({
    runs: [
      {
        id: 203,
        event: "workflow_dispatch",
        status: "queued",
        head_branch: "feature/parser-check",
        path: ".github/workflows/scan-dcinside.yml",
        created_at: "2026-07-19T00:00:00Z",
      },
    ],
    schedule: { kind: schedule.kind, workflow: schedule.workflow },
    ref: "main",
    nowMs: NOW,
  });

  assert.deepEqual(decision, {
    action: "skip",
    reason: "managed_workflow_active",
    runId: 203,
  });
});

test("Backfill may queue behind Hot but skips another active Backfill", () => {
  const configuredSchedule = SCHEDULES["56 */6 * * *"];
  const schedule = {
    kind: configuredSchedule.kind,
    workflow: configuredSchedule.workflow,
  };
  assert.deepEqual(
    decideDispatch({
      runs: [
        {
          id: 301,
          event: "schedule",
          status: "queued",
          path: ".github/workflows/scan-dcinside.yml",
        },
      ],
      schedule,
      ref: "main",
      nowMs: NOW,
    }),
    { action: "dispatch" },
  );

  assert.deepEqual(
    decideDispatch({
      runs: [
        {
          id: 302,
          event: "schedule",
          status: "queued",
          path: ".github/workflows/scan-dcinside-backfill.yml",
        },
      ],
      schedule,
      ref: "main",
      nowMs: NOW,
    }),
    { action: "skip", reason: "backfill_active", runId: 302 },
  );
});

test("a temporary FM run list failure is retried locally without replaying DC", async () => {
  for (const network of [true, false]) {
    const calls = { public: [], fm: [] };
    const waits = [];
    const result = await dispatchScheduledWorkflow({
      cron: "7,22,37,52 * * * *",
      env: { ...ENV, FM_DISPATCH_ENABLED: "1", FM_GITHUB_REPOSITORY: "TodayCommunity" },
      now: () => NOW,
      wait: async ms => { waits.push(ms); },
      fetchImpl: async (url, options) => {
        const lane = url.includes("/TodayCommunity/") ? "fm" : "public";
        calls[lane].push(options.method);
        if (lane === "fm" && calls.fm.length === 1) {
          if (network) throw new TypeError("connection lost");
          return new Response("upstream error", { status: 502 });
        }
        return options.method === "GET" ? jsonResponse({ workflow_runs: [] }) : noContentResponse();
      },
    });
    assert.deepEqual(waits, [1500]);
    assert.deepEqual(calls, { public: ["GET", "POST"], fm: ["GET", "GET", "POST"] });
    assert.equal(result.destinations[1].recoveredList, true);
    assert.equal(result.destinations[0].recoveredList, undefined);
  }
});

test("a dispatch that finished during a run list retry still prevents a duplicate", async () => {
  let tick = NOW;
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "56 */6 * * *", env: ENV, now: () => tick,
    wait: async ms => { tick += ms; },
    fetchImpl: async (url, options) => {
      calls.push(options.method);
      if (calls.length === 1) return jsonResponse({}, 503);
      return jsonResponse({ workflow_runs: [{
        id: 15, event: "workflow_dispatch", head_branch: "main", status: "completed",
        path: ".github/workflows/scan-dcinside-backfill.yml",
        created_at: new Date(NOW + 1000).toISOString(),
      }] });
    },
  });
  assert.deepEqual(calls, ["GET", "GET"]);
  assert.equal(result.destinations[0].reason, "recent_same_workflow_dispatch");
  assert.equal(result.destinations[0].recoveredList, true);
});

test("retries stop after two reads and respect rate limits, bad lists and aborted requests", async () => {
  for (const [reply, count] of [
    [() => jsonResponse({}, 500), 2],
    [() => jsonResponse({}, 504), 2],
    [() => jsonResponse({}, 403), 1],
    [() => jsonResponse({}, 429), 1],
    [() => jsonResponse({}), 1],
    [() => new Response("private garbage"), 1],
    [() => { throw new DOMException("aborted", "AbortError"); }, 1],
    [() => new Response("", { status: 503, headers: { "Retry-After": "60" } }), 1],
    [() => new Response("", { status: 502, headers: { "X-RateLimit-Remaining": "0" } }), 1],
  ]) {
    const calls = [];
    await assert.rejects(dispatchScheduledWorkflow({
      cron: "56 */6 * * *", env: ENV, now: () => NOW, wait: async () => {},
      fetchImpl: async (url, options) => { calls.push(options.method); return reply(); },
    }), error => {
      assert.ok(error instanceof ScheduledDispatchError);
      assert.doesNotMatch(error.destinations[0].error, /private garbage/);
      return true;
    });
    assert.deepEqual(calls, Array(count).fill("GET"));
  }
});

test("an ambiguous POST is never repeated or logged with private response data", async () => {
  for (const network of [true, false]) {
    const calls = [];
    await assert.rejects(dispatchScheduledWorkflow({
      cron: "56 */6 * * *", env: ENV, now: () => NOW,
      wait: async () => assert.fail("unexpected backoff"),
      fetchImpl: async (url, options) => {
        calls.push(options.method);
        if (options.method === "GET") return jsonResponse({ workflow_runs: [] });
        if (network) throw new TypeError("private text");
        return jsonResponse({ message: "private text" }, 503);
      },
    }), error => {
      assert.ok(error instanceof ScheduledDispatchError);
      assert.match(error.destinations[0].error, /dispatches/);
      assert.doesNotMatch(JSON.stringify(error.destinations), /private text|test-token|github\.com/);
      return true;
    });
    assert.deepEqual(calls, ["GET", "POST"]);
  }
});

test("a failed GitHub dispatch response is surfaced as an error", async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount += 1;
    return callCount === 1
      ? jsonResponse({ workflow_runs: [] })
      : jsonResponse({ message: "Forbidden" }, 403);
  };

  await assert.rejects(
    dispatchScheduledWorkflow({
      cron: "56 */6 * * *",
      env: ENV,
      fetchImpl,
      now: () => NOW,
    }),
    (error) => {
      assert.ok(error instanceof ScheduledDispatchError);
      assert.equal(error.kind, "backfill");
      assert.equal(error.destinations.length, 1);
      assert.equal(error.destinations[0].destination, "dcinside");
      assert.equal(error.destinations[0].status, "failed");
      assert.match(error.destinations[0].error, /HTTP 403.*Forbidden/);
      return true;
    },
  );
});

test("a failing FM destination is reported only after the public dispatch is attempted", async () => {
  const calls = [];
  await assert.rejects(
    dispatchScheduledWorkflow({
      cron: "7,22,37,52 * * * *",
      env: {
        ...ENV,
        FM_DISPATCH_ENABLED: "1",
        FM_GITHUB_REPOSITORY: "TodayCommunity",
      },
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (
          options.method === "GET" &&
          url.includes("/TodayCommunity/") &&
          !url.includes("TodayCommunity-Public")
        ) {
          return jsonResponse({ message: "private repository unavailable" }, 404);
        }
        return options.method === "GET"
          ? jsonResponse({ workflow_runs: [] })
          : noContentResponse();
      },
      now: () => NOW,
    }),
    (error) => {
      assert.ok(error instanceof ScheduledDispatchError);
      assert.deepEqual(
        error.destinations.map(({ destination, status }) => ({
          destination,
          status,
        })),
        [
          { destination: "dcinside", status: "dispatched" },
          { destination: "fmkorea", status: "failed" },
        ],
      );
      return true;
    },
  );

  assert.ok(
    calls.some(
      ({ url, options }) =>
        options.method === "POST" && url.includes("TodayCommunity-Public"),
    ),
  );
});

test("invalid FM enable flag is isolated after the public DC dispatch is attempted", async () => {
  const calls = [];
  await assert.rejects(
    dispatchScheduledWorkflow({
      cron: "7,22,37,52 * * * *",
      env: { ...ENV, FM_DISPATCH_ENABLED: "yes" },
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return options.method === "GET"
          ? jsonResponse({ workflow_runs: [] })
          : noContentResponse();
      },
      now: () => NOW,
    }),
    (error) => {
      assert.ok(error instanceof ScheduledDispatchError);
      assert.deepEqual(
        error.destinations.map(({ destination, status }) => ({
          destination,
          status,
        })),
        [
          { destination: "dcinside", status: "dispatched" },
          { destination: "fmkorea", status: "failed" },
        ],
      );
      assert.match(
        error.destinations[1].error,
        /FM_DISPATCH_ENABLED must be either 0 or 1/,
      );
      return true;
    },
  );

  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => url.includes("TodayCommunity-Public")));
});

test("Backfill ignores an invalid FM enable flag", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "56 */6 * * *",
    env: { ...ENV, FM_DISPATCH_ENABLED: "invalid" },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return options.method === "GET"
        ? jsonResponse({ workflow_runs: [] })
        : noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.destinations.length, 1);
  assert.equal(result.destinations[0].destination, "dcinside");
  assert.equal(calls.length, 2);
});

test("game-news cron ignores FM configuration and fails closed on an invalid game flag", async () => {
  const calls = [];
  await assert.rejects(
    dispatchScheduledWorkflow({
      cron: "17 * * * *",
      env: {
        FM_DISPATCH_ENABLED: "invalid",
        GAME_NEWS_DISPATCH_ENABLED: "yes",
      },
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return noContentResponse();
      },
      now: () => NOW,
    }),
    (error) => {
      assert.ok(error instanceof ScheduledDispatchError);
      assert.equal(error.kind, "game-news");
      assert.equal(error.destinations.length, 1);
      assert.equal(error.destinations[0].destination, "game-news");
      assert.equal(error.destinations[0].status, "failed");
      assert.match(
        error.destinations[0].error,
        /GAME_NEWS_DISPATCH_ENABLED must be either 0 or 1/,
      );
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test("non-game schedules ignore an invalid game-news enable flag", async () => {
  const calls = [];
  const result = await dispatchScheduledWorkflow({
    cron: "56 */6 * * *",
    env: { ...ENV, GAME_NEWS_DISPATCH_ENABLED: "invalid" },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return options.method === "GET"
        ? jsonResponse({ workflow_runs: [] })
        : noContentResponse();
    },
    now: () => NOW,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.destinations.length, 1);
  assert.equal(result.destinations[0].destination, "dcinside");
  assert.equal(calls.length, 2);
});
