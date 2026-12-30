const GITHUB_API_ROOT = "https://api.github.com";
const UNQUEUED_CANCEL_CONFLICT_MESSAGE =
  "Cannot cancel a workflow run that has not been queued yet.";
const DC_DESTINATION = "dcinside";
const FMKOREA_DESTINATION = "fmkorea";
const GAME_NEWS_DESTINATION = "game-news";
const AI_PRACTICE_DESTINATION = "ai-practice";
const DC_HOT_WORKFLOW = "scan-dcinside.yml";
const DC_BACKFILL_WORKFLOW = "scan-dcinside-backfill.yml";
const FMKOREA_WORKFLOW = "scan-fmkorea.yml";
const GAME_NEWS_WORKFLOW = "scan-game-news.yml";
const AI_PRACTICE_WORKFLOW = "scan-ai-practice.yml";

export const GITHUB_API_VERSION = "2022-11-28";
export const RECENT_DISPATCH_WINDOW_MS = 10 * 60 * 1000;
export const STALE_QUEUED_RUN_MS = 45 * 60 * 1000;
// DC and FM now share repository history with AI and news. Keep the full
// 45-minute queue window visible even when there are extra manual runs.
export const RUN_LIST_PAGE_SIZE = 30;

export const SCHEDULES = Object.freeze({
  "7,22,37,52 * * * *": Object.freeze({
    kind: "hot",
    workflow: DC_HOT_WORKFLOW,
    destinations: Object.freeze([DC_DESTINATION, FMKOREA_DESTINATION]),
  }),
  "56 */6 * * *": Object.freeze({
    kind: "backfill",
    workflow: DC_BACKFILL_WORKFLOW,
    destinations: Object.freeze([DC_DESTINATION]),
  }),
  "17 * * * *": Object.freeze({
    kind: "game-news",
    workflow: GAME_NEWS_WORKFLOW,
    destinations: Object.freeze([GAME_NEWS_DESTINATION]),
  }),
  // Retry the scheduling opportunity hourly; the independent D1 due gate
  // performs collection only six hours after the last successful full run.
  "43 * * * *": Object.freeze({
    kind: "ai-practice",
    workflow: AI_PRACTICE_WORKFLOW,
    destinations: Object.freeze([AI_PRACTICE_DESTINATION]),
  }),
});

const DC_MANAGED_WORKFLOWS = new Set([
  DC_HOT_WORKFLOW,
  DC_BACKFILL_WORKFLOW,
]);

const FMKOREA_MANAGED_WORKFLOWS = new Set([FMKOREA_WORKFLOW]);
const GAME_NEWS_MANAGED_WORKFLOWS = new Set([GAME_NEWS_WORKFLOW]);
const AI_PRACTICE_MANAGED_WORKFLOWS = new Set([AI_PRACTICE_WORKFLOW]);

export function workflowForCron(cron) {
  const schedule = SCHEDULES[cron];
  if (!schedule) {
    throw new Error(`Unsupported scheduler cron: ${cron || "<missing>"}`);
  }
  return schedule;
}

function requireEnv(env, name) {
  const value = env?.[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required Worker binding: ${name}`);
  }
  return value.trim();
}

function workflowFileForRun(run) {
  if (typeof run?.path !== "string") {
    return "";
  }
  const pathWithoutRef = run.path.split("@")[0];
  return pathWithoutRef.split("/").at(-1) || "";
}

function isActiveRun(run) {
  return typeof run?.status === "string" && run.status !== "completed";
}

function isRecentSameDispatch(run, workflow, ref, nowMs, windowMs) {
  if (
    run?.event !== "workflow_dispatch" ||
    workflowFileForRun(run) !== workflow ||
    run?.head_branch !== ref
  ) {
    return false;
  }

  const createdAtMs = Date.parse(run.created_at);
  if (!Number.isFinite(createdAtMs)) {
    return false;
  }
  const ageMs = nowMs - createdAtMs;
  return ageMs >= 0 && ageMs <= windowMs;
}

function isStaleQueuedRun(run, ref, nowMs, staleQueuedMs) {
  if (
    run?.status !== "queued" ||
    run?.head_branch !== ref ||
    run?.id === undefined ||
    run?.id === null
  ) {
    return false;
  }

  const createdAtMs = Date.parse(run.created_at);
  if (!Number.isFinite(createdAtMs)) {
    return false;
  }
  const ageMs = nowMs - createdAtMs;
  return ageMs >= staleQueuedMs;
}

export function decideDispatch({
  runs,
  schedule,
  ref,
  nowMs,
  recentWindowMs = RECENT_DISPATCH_WINDOW_MS,
  staleQueuedMs = STALE_QUEUED_RUN_MS,
  managedWorkflows = DC_MANAGED_WORKFLOWS,
}) {
  const recentSameDispatch = runs.find((run) =>
    // AI manual validation does not advance its persisted collection clock.
    // A completed validation must not suppress the next real scheduled run;
    // completed scheduled duplicates are cheap no-ops at the D1 due gate.
    !(schedule.kind === "ai-practice" && run?.status === "completed") &&
    isRecentSameDispatch(
      run,
      schedule.workflow,
      ref,
      nowMs,
      recentWindowMs,
    ),
  );
  if (recentSameDispatch) {
    return {
      action: "skip",
      reason: "recent_same_workflow_dispatch",
      runId: recentSameDispatch.id,
    };
  }

  const activeManagedRuns = runs.filter(
    (run) =>
      isActiveRun(run) && managedWorkflows.has(workflowFileForRun(run)),
  );
  // Both public collectors share scan-dcinside with cancel-in-progress
  // disabled. Let exactly one Hot run wait behind an executing finalizer.
  // Any other active run (including one pending Hot) retains the old gate.
  const only = activeManagedRuns.length === 1 ? activeManagedRuns[0] : null;
  if (
    schedule.kind === "hot" &&
    schedule.workflow === DC_HOT_WORKFLOW &&
    only?.event === "workflow_dispatch" && only.status === "in_progress" &&
    only.head_branch === ref &&
    workflowFileForRun(only) === DC_BACKFILL_WORKFLOW
  ) {
    return { action: "dispatch", reason: "wait_for_finalizer" };
  }
  const blockingRuns = schedule.kind === "backfill"
    ? activeManagedRuns.filter(
        (run) => workflowFileForRun(run) === schedule.workflow,
      )
    : activeManagedRuns;
  if (blockingRuns.length > 0) {
    const protectedRun = blockingRuns.find(
      (run) => schedule.kind === "ai-practice" ||
        !isStaleQueuedRun(run, ref, nowMs, staleQueuedMs),
    );
    if (protectedRun) {
      return {
        action: "skip",
        reason:
          schedule.kind === "backfill"
            ? "backfill_active"
            : "managed_workflow_active",
        runId: protectedRun.id,
      };
    }
    return {
      action: "replace",
      reason: "stale_queued_run",
      runIds: blockingRuns.map((run) => run.id),
    };
  }

  return { action: "dispatch" };
}

function optionalDispatchConfig(env, bindingName) {
  const value = env?.[bindingName];
  if (value === undefined || value === null || String(value).trim() === "") {
    return { enabled: false };
  }

  const normalized = String(value).trim();
  if (normalized === "0") {
    return { enabled: false };
  }
  if (normalized === "1") {
    return { enabled: true };
  }
  return {
    enabled: true,
    error: new Error(`${bindingName} must be either 0 or 1`),
  };
}

function destinationsForSchedule(schedule, env, nowMs) {
  const destinations = [];
  for (const destination of schedule.destinations) {
    if (destination === DC_DESTINATION) {
      destinations.push({
        destination,
        repositoryBinding: "GITHUB_REPOSITORY",
        schedule: { kind: schedule.kind, workflow: schedule.workflow },
        managedWorkflows: DC_MANAGED_WORKFLOWS,
        allowUnqueuedStaleReplacement: true,
      });
      continue;
    }

    if (destination === FMKOREA_DESTINATION) {
      const config = optionalDispatchConfig(env, "FM_DISPATCH_ENABLED");
      if (config.enabled) {
        destinations.push({
          destination,
          repositoryBinding: "FM_GITHUB_REPOSITORY",
          schedule: { kind: "hot", workflow: FMKOREA_WORKFLOW },
          managedWorkflows: FMKOREA_MANAGED_WORKFLOWS,
          allowUncanceledStaleReplacement: true,
          allowUnqueuedStaleReplacement: true,
          inputs: {
            dispatched_at: new Date(nowMs).toISOString(),
            persist: "true",
            max_pages_per_target: "0",
          },
          configurationError: config.error,
        });
      }
      continue;
    }

    if (destination === GAME_NEWS_DESTINATION) {
      const config = optionalDispatchConfig(
        env,
        "GAME_NEWS_DISPATCH_ENABLED",
      );
      if (config.enabled) {
        destinations.push({
          destination,
          repositoryBinding: "GAME_NEWS_GITHUB_REPOSITORY",
          schedule: { kind: "game-news", workflow: GAME_NEWS_WORKFLOW },
          managedWorkflows: GAME_NEWS_MANAGED_WORKFLOWS,
          allowUncanceledStaleReplacement: true,
          allowUnqueuedStaleReplacement: true,
          inputs: {
            dispatched_at: new Date(nowMs).toISOString(),
            persist: "true",
          },
          configurationError: config.error,
        });
      }
      continue;
    }

    if (destination === AI_PRACTICE_DESTINATION) {
      const config = optionalDispatchConfig(env, "AI_PRACTICE_DISPATCH_ENABLED");
      if (config.enabled) {
        destinations.push({
          destination,
          repositoryBinding: "AI_PRACTICE_GITHUB_REPOSITORY",
          schedule: { kind: "ai-practice", workflow: AI_PRACTICE_WORKFLOW },
          // The one shared Windows runner serializes execution. A game-news
          // run must not suppress AI queueing or be canceled by this lane.
          managedWorkflows: AI_PRACTICE_MANAGED_WORKFLOWS,
          inputs: {
            dispatched_at: new Date(nowMs).toISOString(),
            persist: "true",
            scheduled: "true",
            max_items: "18",
          },
          configurationError: config.error,
        });
      }
      continue;
    }

    throw new Error(`Unsupported scheduler destination: ${destination}`);
  }
  return destinations;
}

function githubHeaders(token, includeJsonBody = false) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "TodayCommunity-Cloudflare-Scheduler",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
  if (includeJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function githubRequest(fetchImpl, url, options) {
  const phase = options.method === "GET" ? "list" : url.split("/").at(-1);
  let response;
  try {
    response = await fetchImpl(url, options);
  } catch (cause) {
    const error = new Error(`GitHub API ${phase} failed before a response`);
    error.transient = cause?.name !== "AbortError";
    throw error;
  }
  if (!response.ok) {
    // Worker errors are logged. Keep raw GitHub responses and request
    // identifiers out of the logs, including on private destinations.
    const rawResponseBody = await response.text().catch(() => "");
    const detail = response.status === 403 ? " Forbidden" : "";
    const error = new Error(
      `GitHub API ${phase} failed with HTTP ${response.status}${detail}`,
    );
    error.status = response.status;
    error.transient = [500, 502, 503, 504].includes(response.status) &&
      !response.headers.has("retry-after") && response.headers.get("x-ratelimit-remaining") !== "0";
    try {
      const responsePayload = JSON.parse(rawResponseBody);
      if (responsePayload?.message === UNQUEUED_CANCEL_CONFLICT_MESSAGE) {
        error.githubMessage = UNQUEUED_CANCEL_CONFLICT_MESSAGE;
      }
    } catch {
      // Non-JSON GitHub or test responses have no structured message.
    }
    throw error;
  }

  if (response.status === 204) {
    return null;
  }
  try {
    const responseBody = await response.text();
    return responseBody.trim() ? JSON.parse(responseBody) : null;
  } catch {
    throw new Error(`GitHub API ${phase} returned an unreadable response`);
  }
}

function isServerSideGithubError(error) {
  return error?.status >= 500 && error?.status <= 599;
}

function isUnqueuedCancelConflict(error) {
  return (
    error?.status === 409 &&
    error?.githubMessage === UNQUEUED_CANCEL_CONFLICT_MESSAGE
  );
}

async function dispatchDestination({
  destination,
  repositoryBinding,
  schedule,
  managedWorkflows,
  env,
  fetchImpl,
  nowMs,
  now,
  wait,
  recentWindowMs,
  staleQueuedMs,
  inputs,
  configurationError,
  allowUncanceledStaleReplacement = false,
  allowUnqueuedStaleReplacement = false,
}) {
  if (configurationError) {
    throw configurationError;
  }

  const token = requireEnv(env, "GITHUB_DISPATCH_TOKEN");
  const owner = requireEnv(env, "GITHUB_OWNER");
  const repository = requireEnv(env, repositoryBinding);
  const ref = requireEnv(env, "GITHUB_REF");
  const repositoryPath = `${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;

  // AI's workflow-scoped list keeps a long-queued run visible even while
  // unrelated private workflows fill the repository's recent-run window.
  const runsPath = schedule.kind === "ai-practice"
    ? `actions/workflows/${encodeURIComponent(schedule.workflow)}/runs`
    : "actions/runs";
  const runsUrl =
    `${GITHUB_API_ROOT}/repos/${repositoryPath}/${runsPath}` +
    `?per_page=${RUN_LIST_PAGE_SIZE}` +
    "&event=workflow_dispatch" +
    `&branch=${encodeURIComponent(ref)}`;
  const listRuns = () => githubRequest(fetchImpl, runsUrl, {
    method: "GET",
    headers: githubHeaders(token),
  });
  // A list failure occurs before any mutation for this destination.
  // Never replay a dispatch or cancellation on an ambiguous response.
  let runsResponse;
  let recoveredList = false;
  try {
    runsResponse = await listRuns();
  } catch (error) {
    if (!error?.transient) throw error;
    await wait(1500);
    runsResponse = await listRuns();
    recoveredList = true;
  }
  if (!Array.isArray(runsResponse?.workflow_runs)) {
    throw new Error(
      `${destination} GitHub workflow runs response did not contain workflow_runs`,
    );
  }

  const decisionTime = recoveredList ? Math.max(nowMs, now()) : nowMs;
  if (!Number.isFinite(decisionTime)) throw new Error("Invalid run list timestamp");
  const decision = decideDispatch({
    runs: runsResponse.workflow_runs,
    schedule,
    ref,
    nowMs: decisionTime,
    recentWindowMs,
    staleQueuedMs,
    managedWorkflows,
  });
  if (decision.action === "skip") {
    return {
      destination,
      repository,
      status: "skipped",
      kind: schedule.kind,
      workflow: schedule.workflow,
      reason: decision.reason,
      runId: decision.runId,
      ...(recoveredList ? { recoveredList } : {}),
    };
  }

  const canceledRunIds = [];
  const forceCanceledRunIds = [];
  const uncanceledRunIds = [];
  if (decision.action === "replace") {
    for (const runId of decision.runIds) {
      const cancelUrl =
        `${GITHUB_API_ROOT}/repos/${repositoryPath}/actions/runs/` +
        `${encodeURIComponent(runId)}/cancel`;
      try {
        await githubRequest(fetchImpl, cancelUrl, {
          method: "POST",
          headers: githubHeaders(token),
        });
        canceledRunIds.push(runId);
      } catch (error) {
        const cancelFailedServerSide = isServerSideGithubError(error);
        const cancelFailedBeforeQueue = isUnqueuedCancelConflict(error);
        if (!cancelFailedServerSide && !cancelFailedBeforeQueue) {
          throw error;
        }

        const forceCancelUrl =
          `${GITHUB_API_ROOT}/repos/${repositoryPath}/actions/runs/` +
          `${encodeURIComponent(runId)}/force-cancel`;
        try {
          await githubRequest(fetchImpl, forceCancelUrl, {
            method: "POST",
            headers: githubHeaders(token),
          });
          canceledRunIds.push(runId);
          forceCanceledRunIds.push(runId);
        } catch (forceCancelError) {
          const forceCancelFailedServerSide =
            isServerSideGithubError(forceCancelError);
          const forceCancelFailedBeforeQueue =
            isUnqueuedCancelConflict(forceCancelError);
          const forceCancelFailureIsRetryable =
            forceCancelFailedServerSide || forceCancelFailedBeforeQueue;
          const unqueuedConflictConfirmed =
            cancelFailedBeforeQueue || forceCancelFailedBeforeQueue;
          const replacementAllowed =
            (
              allowUncanceledStaleReplacement &&
              forceCancelFailedServerSide
            ) ||
            (
              allowUnqueuedStaleReplacement &&
              unqueuedConflictConfirmed &&
              forceCancelFailureIsRetryable
            );
          if (!replacementAllowed) {
            throw forceCancelError;
          }
          uncanceledRunIds.push(runId);
        }
      }
    }
  }

  const dispatchUrl =
    `${GITHUB_API_ROOT}/repos/${repositoryPath}/actions/workflows/` +
    `${encodeURIComponent(schedule.workflow)}/dispatches`;
  const body = { ref };
  if (inputs !== undefined) {
    body.inputs = inputs;
  }
  await githubRequest(fetchImpl, dispatchUrl, {
    method: "POST",
    headers: githubHeaders(token, true),
    body: JSON.stringify(body),
  });

  let status = "dispatched";
  if (decision.action === "replace") {
    status = uncanceledRunIds.length > 0
      ? "dispatched_with_uncanceled_stale_queued"
      : "replaced_stale_queued";
  }
  const result = {
    destination,
    repository,
    status,
    ...(recoveredList ? { recoveredList } : {}),
    kind: schedule.kind,
    workflow: schedule.workflow,
    ref,
  };
  if (decision.reason) result.reason = decision.reason;
  if (decision.action === "replace") {
    result.canceledRunIds = canceledRunIds;
    if (forceCanceledRunIds.length > 0) {
      result.forceCanceledRunIds = forceCanceledRunIds;
    }
    if (uncanceledRunIds.length > 0) {
      result.uncanceledRunIds = uncanceledRunIds;
    }
  }
  return result;
}

export class ScheduledDispatchError extends AggregateError {
  constructor(kind, failures, destinations) {
    super(
      failures,
      `Scheduled ${kind} dispatch failed for ${destinations
        .filter(({ status }) => status === "failed")
        .map(({ destination }) => destination)
        .join(", ")}`,
    );
    this.name = "ScheduledDispatchError";
    this.kind = kind;
    this.destinations = destinations;
  }
}

export async function dispatchScheduledWorkflow({
  cron,
  env,
  fetchImpl = fetch,
  now = () => Date.now(),
  wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  recentWindowMs = RECENT_DISPATCH_WINDOW_MS,
  staleQueuedMs = STALE_QUEUED_RUN_MS,
}) {
  const schedule = workflowForCron(cron);
  const nowMs = now();
  if (!Number.isFinite(nowMs)) {
    throw new Error("Scheduler clock returned an invalid timestamp");
  }

  const destinations = destinationsForSchedule(schedule, env, nowMs);

  const settled = await Promise.allSettled(
    destinations.map((destination) =>
      dispatchDestination({
        ...destination,
        env,
        fetchImpl,
        nowMs,
        now,
        wait,
        recentWindowMs,
        staleQueuedMs,
      }),
    ),
  );
  const results = settled.map((outcome, index) => {
    if (outcome.status === "fulfilled") {
      return outcome.value;
    }
    const error =
      outcome.reason instanceof Error
        ? outcome.reason.message
        : String(outcome.reason);
    return {
      destination: destinations[index].destination,
      status: "failed",
      kind: destinations[index].schedule.kind,
      workflow: destinations[index].schedule.workflow,
      error,
    };
  });
  const failures = settled
    .filter(({ status }) => status === "rejected")
    .map(({ reason }) => reason);
  if (failures.length > 0) {
    throw new ScheduledDispatchError(schedule.kind, failures, results);
  }

  return {
    status: "completed",
    kind: schedule.kind,
    destinations: results,
  };
}

export default {
  async scheduled(controller, env) {
    try {
      const result = await dispatchScheduledWorkflow({
        cron: controller.cron,
        env,
      });
      console.log("TodayCommunity scheduler result", JSON.stringify(result));
      return result;
    } catch (error) {
      console.error(
        "TodayCommunity scheduler failure",
        JSON.stringify({
          name: error?.name,
          message: error?.message,
          kind: error?.kind,
          destinations: error?.destinations,
        }),
      );
      throw error;
    }
  },
};
