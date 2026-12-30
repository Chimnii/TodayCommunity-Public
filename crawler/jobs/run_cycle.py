from __future__ import annotations

import argparse
import json
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable, Dict, List, Optional, Sequence
from urllib.parse import parse_qs, urlparse

from crawler import chrome_documents
from crawler.config import get_env, get_required_env, is_truthy
from crawler.coverage import (
    CoverageAbsence,
    CoverageAbsenceRepository,
    CoverageInterval,
    CoverageRepository,
    contains_post_id,
    merge_scanned_interval,
    normalize_effective_coverage,
)
from crawler.dc_curation import CURATED_SOURCES, stage_observations
from crawler.d1 import (
    D1Client,
    d1_usage_label,
    d1_usage_snapshot,
    d1_usage_summary,
)
from crawler.jobs.scan_new_posts import (
    CrawlBlockedError,
    CrawlSourceError,
    CrawlTimeoutError,
    CrawlTransientError,
    fetch_html,
    mark_posts_deleted,
    record_run,
    update_finalized_posts,
    upsert_posts,
    upsert_source,
    utc_now,
)
from crawler.parsers.dcinside import (
    DcinsideListParser,
    DcinsideNavigationDiagnostics,
    DcinsidePost,
    is_qualifying_post,
    navigation_page_relationships_are_valid,
)
from crawler.runtime import (
    BACKFILL_PHASE,
    HOT_PHASE,
    CycleBlocked,
    CycleRuntime,
    RuntimeLimitReached,
)
from crawler.state import SourceState, get_source_state, save_source_state
from crawler.targets import TargetBoard, get_target
from crawler.timestamps import canonical_utc


DEFAULT_FINALIZATION_AGE_HOURS = 12.0
DEFAULT_HOT_LOOKBACK_MINUTES = 180.0
DEFAULT_HOT_MAX_SECONDS = 7 * 60.0
DEFAULT_CYCLE_MAX_SECONDS = 20 * 60.0
DEFAULT_MIN_REQUEST_INTERVAL_SECONDS = 10.0
DEFAULT_DEEP_RESERVED_SECONDS = 5 * 60.0
DEFAULT_BLOCK_COOLDOWN_HOURS = 6.0
DEFAULT_TRANSIENT_FETCH_ATTEMPTS = 2
RECENT_COVERAGE_IDS = 4096
MAX_ALTERNATE_GAP_PAGES = 4

CYCLE_MODE_FULL = "full"
CYCLE_MODE_HOT = "hot"
CYCLE_MODE_BACKFILL = "backfill"
VALID_CYCLE_MODES = (
    CYCLE_MODE_FULL,
    CYCLE_MODE_HOT,
    CYCLE_MODE_BACKFILL,
)


@dataclass(frozen=True)
class CycleConfig:
    finalization_age_hours: float = DEFAULT_FINALIZATION_AGE_HOURS
    hot_lookback_minutes: float = DEFAULT_HOT_LOOKBACK_MINUTES
    hot_max_seconds: float = DEFAULT_HOT_MAX_SECONDS
    cycle_max_seconds: float = DEFAULT_CYCLE_MAX_SECONDS
    min_request_interval_seconds: float = DEFAULT_MIN_REQUEST_INTERVAL_SECONDS
    deep_reserved_seconds: float = DEFAULT_DEEP_RESERVED_SECONDS
    block_cooldown_hours: float = DEFAULT_BLOCK_COOLDOWN_HOURS
    transient_fetch_attempts: int = DEFAULT_TRANSIENT_FETCH_ATTEMPTS
    recent_first: bool = False
    recent_only: bool = False

    def __post_init__(self) -> None:
        if self.finalization_age_hours <= 0:
            raise ValueError("finalization_age_hours must be positive")
        if self.hot_lookback_minutes <= 0:
            raise ValueError("hot_lookback_minutes must be positive")
        if self.hot_max_seconds <= 0 or self.hot_max_seconds > self.cycle_max_seconds:
            raise ValueError("hot_max_seconds must fit inside cycle_max_seconds")
        if self.min_request_interval_seconds <= 0:
            raise ValueError("min_request_interval_seconds must be positive")
        if not 0 <= self.deep_reserved_seconds < self.cycle_max_seconds:
            raise ValueError(
                "deep_reserved_seconds must be nonnegative and fit inside "
                "cycle_max_seconds"
            )
        if (
            self.deep_reserved_seconds > 0
            and self.hot_max_seconds + self.deep_reserved_seconds
            >= self.cycle_max_seconds
        ):
            raise ValueError(
                "cycle_max_seconds must leave time between the hot and history windows"
            )
        if self.block_cooldown_hours <= 0:
            raise ValueError("block_cooldown_hours must be positive")
        if not 1 <= self.transient_fetch_attempts <= 3:
            raise ValueError("transient_fetch_attempts must be between 1 and 3")


@dataclass
class PageSnapshot:
    page: int
    posts: List[DcinsidePost]
    fetch_order: int = 0
    coverage_ordered: bool = True
    navigation_valid: bool = False
    current_page: Optional[int] = None
    last_page: Optional[int] = None
    can_prove_last_page: bool = False
    pagination_clamped: bool = False
    parse_complete: bool = True

    @property
    def newest_created_at(self) -> datetime:
        return max(parse_datetime(post.created_at) for post in self.posts)

    @property
    def oldest_created_at(self) -> datetime:
        return min(parse_datetime(post.created_at) for post in self.posts)


@dataclass
class PhaseSummary:
    run_type: str
    status: str = "completed"
    scanned_pages: int = 0
    scanned_posts: int = 0
    matched_posts: int = 0
    hot_persisted_posts: Optional[int] = None
    target_complete: bool = False
    committed_intervals: int = 0
    confirmed_absences: int = 0
    deleted_posts: int = 0
    stop_reason: str = ""
    oldest_seen_at: str = ""
    pages: List[int] = field(default_factory=list)
    unordered_pages: List[int] = field(default_factory=list)
    # Counts of responses (including retries) in the job output only.
    unverified_responses: Dict[str, int] = field(default_factory=dict)
    gap_probe_routes: Dict[str, int] = field(default_factory=dict)

    def metadata(self) -> str:
        return json.dumps(
            {
                "target_complete": self.target_complete,
                "committed_intervals": self.committed_intervals,
                "confirmed_absences": self.confirmed_absences,
                "deleted_posts": self.deleted_posts,
                "hot_persisted_posts": self.hot_persisted_posts,
                "stop_reason": self.stop_reason,
                "oldest_seen_at": self.oldest_seen_at,
                "pages": self.pages,
                **({"unordered_pages": self.unordered_pages} if self.unordered_pages else {}),
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )

    def stored_diagnostic(self) -> str:
        # Keep the complete phase in the job output. A routine hot pass has
        # no coverage decision to audit and already has dedicated counters.
        if (
            self.run_type == "hot_scan" and self.status == "completed"
            and self.target_complete and self.stop_reason == "lookback_reached"
            and not (self.committed_intervals or self.confirmed_absences or self.deleted_posts)
        ):
            return ""
        return self.metadata()


class CoverageChanged(RuntimeError):
    """Abort stale historical target selection after absence invalidation."""

    def __init__(self, page: int, posts: Sequence[DcinsidePost]) -> None:
        super().__init__("Stored absence evidence was contradicted by a fetched page.")
        self.page = page
        self.posts = list(posts)


class CoverageOrderUnsafe(RuntimeError):
    """Stop one coverage lane without discarding collection-safe rows."""

    def __init__(self, snapshot: PageSnapshot) -> None:
        super().__init__(
            f"Page {snapshot.page} is complete but not coverage ordered."
        )
        self.snapshot = snapshot


class BackfillPageClamped(CrawlSourceError):
    """Carry collection-safe last-page evidence without allowing coverage."""

    def __init__(
        self,
        *,
        requested_page: int,
        rendered_page: int,
        board_id: str,
        posts: Sequence[DcinsidePost],
        coverage_ordered: bool,
    ) -> None:
        super().__init__(
            "Backfill pagination could not be safely verified "
            f"(requested_page={requested_page}, rendered_page={rendered_page}, "
            f"board_id={board_id!r}): requested_page_mismatch: source rendered "
            "an earlier page"
        )
        self.requested_page = requested_page
        self.rendered_page = rendered_page
        self.posts = list(posts)
        self.coverage_ordered = bool(coverage_ordered)


class CrawlCycle:
    def __init__(
        self,
        *,
        target: TargetBoard,
        config: CycleConfig,
        runtime: CycleRuntime,
        client: Optional[D1Client] = None,
        fetcher: Callable[[str, float], str] = fetch_html,
        cycle_started_at: Optional[datetime] = None,
        mode: str = CYCLE_MODE_FULL,
        retry_source_block: bool = False,
        curate_new_posts: bool = False,
    ) -> None:
        if mode not in VALID_CYCLE_MODES:
            choices = ", ".join(VALID_CYCLE_MODES)
            raise ValueError(f"unknown crawl mode {mode!r}; expected one of: {choices}")
        if mode != CYCLE_MODE_HOT and not config.recent_only and config.deep_reserved_seconds <= 0:
            raise ValueError(
                "full and backfill crawl modes require a positive history reservation"
            )
        self.curate_new_posts = curate_new_posts and target.key in CURATED_SOURCES
        self.target = target
        self.config = config
        self.runtime = runtime
        self.client = client
        self._d1_usage_start = d1_usage_snapshot(client) if client else None
        self.fetcher = fetcher
        self.mode = mode
        self.retry_source_block = retry_source_block
        self.cycle_started_at = ensure_aware(
            cycle_started_at or datetime.now(timezone.utc)
        ).replace(microsecond=0)
        self.run_started_at = canonical_utc(self.cycle_started_at)
        self.finalization_cutoff = self.cycle_started_at - timedelta(
            hours=config.finalization_age_hours
        )
        # Allow four six-hour opportunities to observe a mature post. An
        # outage or an empty coverage table must not restart an old crawl.
        self.recent_floor = (
            self.finalization_cutoff - timedelta(days=1) if config.recent_only else None
        )
        self.hot_cutoff = self.cycle_started_at - timedelta(
            minutes=config.hot_lookback_minutes
        )
        self.coverage_repository = CoverageRepository(client) if client else None
        self.absence_repository = (
            CoverageAbsenceRepository(client) if client else None
        )
        self.coverage: List[CoverageInterval] = []
        self.coverage_absences: List[CoverageAbsence] = []
        self.pending_absence: Optional[CoverageAbsence] = None
        self.absence_recheck_page: Optional[int] = None
        self.source_state = SourceState(source_key=target.key)
        self.block_response: Optional[dict] = None
        self.summaries: List[PhaseSummary] = []
        self.persistence_warnings: List[str] = []
        self._historical_phase_active = False
        # Current-cycle navigation hints only. A history check always issues
        # a new request and verifies the page before using it as evidence.
        self._recent_id_ranges: Dict[int, tuple[int, int]] = {}
        # Positive observations for this diagnostic only. Never consult these
        # IDs for range selection, absence, completion, or persistence.
        self._recent_seen_ids: set[int] = set()
        self._bumped_cutoff_probe = False
        self.target_board_id = board_id_from_url(target.board_url)
        # Historical exhaustion needs fresh page-1 end-navigation evidence
        # plus proof from the fetched final page. Page 1 can contain notices
        # and expose an inflated estimate, so accept a smaller verified final
        # page while rejecting a final page beyond the fresh head estimate.
        self.observed_head_last_page: Optional[int] = None

        if self.client:
            upsert_source(self.client, self.target, self.run_started_at)
            self.source_state = get_source_state(self.client, self.target.key) or self.source_state
            # Hot-only runs never consult the growing historical state sets.
            # They look up absence evidence lazily by the bounded IDs observed
            # on each fetched page. Full/backfill runs still load both sets to
            # select and prove historical coverage targets.
            if self.mode in {CYCLE_MODE_FULL, CYCLE_MODE_BACKFILL}:
                self.coverage = self.coverage_repository.load(self.target.key)
                self.coverage_absences = self.absence_repository.load(self.target.key)
            self._restore_block_cooldown_from_runs()

    @chrome_documents.document_session()
    def run(self) -> Dict[str, object]:
        blocked_until = parse_optional_datetime(self.source_state.blocked_until)
        if blocked_until and blocked_until > self.cycle_started_at and not self.retry_source_block:
            return self._result(
                "cooldown",
                self.summaries,
                f"source cooldown remains active until {canonical_utc(blocked_until)}",
            )

        try:
            if self.mode in {CYCLE_MODE_FULL, CYCLE_MODE_HOT}:
                self._run_hot_scan()
            if self.mode in {CYCLE_MODE_FULL, CYCLE_MODE_BACKFILL}:
                self._run_backfill()
        except CycleBlocked as exc:
            self._mark_active_phase("blocked", exc.reason)
            self._record_block(exc.reason, self.summaries)
            return self._result("blocked", self.summaries, str(exc))
        except CrawlBlockedError as exc:
            try:
                self.runtime.block(str(exc))
            except CycleBlocked as blocked:
                self._mark_active_phase("blocked", blocked.reason)
                self._record_block(blocked.reason, self.summaries)
                return self._result("blocked", self.summaries, str(blocked))
        except (CrawlSourceError, RuntimeError) as exc:
            self._mark_active_phase("failed", str(exc))
            self._record_failure(str(exc), self.summaries)
            return self._result("failed", self.summaries, str(exc))
        except Exception as exc:
            self._mark_active_phase("failed", str(exc))
            self._record_failure(str(exc), self.summaries)
            return self._result("failed", self.summaries, str(exc))

        if self.retry_source_block and any(item.scanned_posts > 0 for item in self.summaries):
            # Only acknowledge the old block after validated collection. A new
            # block or fetch/persistence error returns above and keeps protection.
            self.source_state.blocked_until = ""
            self.source_state.state_metadata["block_retry_succeeded_at"] = self.run_started_at
        if self.client:
            try:
                save_source_state(self.client, self.source_state)
            except Exception as exc:
                self.persistence_warnings.append(
                    f"Could not save non-authoritative source hints: {exc}"
                )
        overall_status = "partial" if any(item.status == "partial" for item in self.summaries) else "completed"
        return self._result(overall_status, self.summaries)

    def _run_hot_scan(self) -> PhaseSummary:
        summary = PhaseSummary(run_type="hot_scan")
        self.summaries.append(summary)
        deduped: Dict[str, DcinsidePost] = {}
        page = 1

        while True:
            try:
                snapshot = self._fetch_page(page, HOT_PHASE)
            except CrawlTransientError:
                # Do not lose fully validated pages on a later transport
                # failure. The failed request still fails the entire run.
                if deduped and self.client:
                    self._persist_hot_posts(summary, list(deduped.values()))
                raise
            except RuntimeLimitReached as exc:
                if exc.scope == "cycle":
                    raise
                summary.status = "partial"
                summary.stop_reason = exc.reason
                break

            if snapshot.pagination_clamped:
                # DCInside renders its physical final page when a sequential
                # request goes past the end. The real final page was already
                # collected on the preceding request, so do not double-count
                # or persist this duplicate response.
                summary.target_complete = True
                summary.stop_reason = "feed_exhausted"
                break

            self._update_summary(summary, snapshot)
            for post in self._within_window(snapshot.posts):
                if self.curate_new_posts or is_qualifying_post(
                    post,
                    self.target.min_upvotes,
                    self.target.min_comments,
                    policy=self.target.policy,
                    subject_rules=self.target.subject_rules,
                ):
                    deduped[post.external_post_id] = post

            if (
                snapshot.coverage_ordered
                and snapshot.oldest_created_at <= self.hot_cutoff
            ):
                summary.target_complete = True
                summary.stop_reason = "lookback_reached"
                break
            page += 1

        self._persist_hot_posts(summary, list(deduped.values()))
        if self.client:
            self._record_summary(summary)
        return summary

    def _persist_hot_posts(self, summary, qualifying_posts):
        if self.mode == CYCLE_MODE_HOT:
            # A later batch failure should leave the freshest Hot candidates
            # persisted first. Keep the legacy scan order in full cycles.
            qualifying_posts.sort(
                key=lambda post: (
                    parse_datetime(post.created_at),
                    int(post.external_post_id),
                ),
                reverse=True,
            )
        qualifying = [asdict(post) for post in qualifying_posts]
        summary.matched_posts = sum(post["qualifies_by"] != "none" for post in qualifying)
        if self.client and self.curate_new_posts:
            visible = stage_observations(self.client, self.target, qualifying, self.run_started_at)
            qualifying = [post for post in visible if post["qualifies_by"] != "none"]
        if self.client:
            # Phase deadlines stop new source requests. Once rows have already
            # been collected, always attempt their idempotent D1 writes; real
            # D1 stalls remain visible through the workflow's outer timeout.
            on_batch_persisted: Optional[Callable[[int], None]] = None
            if self.mode == CYCLE_MODE_HOT:
                summary.hot_persisted_posts = 0

                def record_hot_persisted(count: int) -> None:
                    assert summary.hot_persisted_posts is not None
                    summary.hot_persisted_posts += count

                on_batch_persisted = record_hot_persisted

            upsert_posts(
                self.client,
                self.target,
                qualifying,
                self.run_started_at,
                on_batch_persisted=on_batch_persisted,
            )

    def _run_backfill(self) -> List[PhaseSummary]:
        if self.config.recent_only:
            recent = self._run_recent_finalization()
            if self.client:
                self._record_summary(recent)
            return [recent]

        # Recent finalization first connects the moving cutoff boundary to
        # authoritative coverage. History then spends the reserved window on
        # the newest remaining gap before extending the oldest frontier.
        # Request counts are telemetry, not an execution budget.
        reconciled_deletions = self._sync_confirmed_deletions()
        recent = self._run_recent_finalization()
        if recent.stop_reason == "no_finalizable_posts":
            historical = PhaseSummary(
                run_type="backfill_history",
                target_complete=False,
                stop_reason="deferred_no_finalizable_posts",
            )
            self.summaries.append(historical)
        else:
            historical = self._run_historical_backfill()
        historical.deleted_posts += reconciled_deletions

        if self.client:
            self._record_summary(recent)
            self._record_summary(historical)
        return [recent, historical]

    def _run_recent_finalization(self) -> PhaseSummary:
        summary = PhaseSummary(run_type="finalize_recent")
        self.summaries.append(summary)

        try:
            # A full cycle gets fresh page-1 pagination evidence from Hot. A
            # dedicated Backfill run can start from a saved cutoff hint instead,
            # so probe the head first when the normal cutoff search will not.
            # History exhaustion remains fail-closed without this observation.
            cutoff_page_hint = positive_int(
                self.source_state.state_metadata.get("finalize_page_hint"),
                default=1,
            )
            if (
                self.mode == CYCLE_MODE_BACKFILL
                and not self.config.recent_only
                and self.observed_head_last_page is None
                and cutoff_page_hint != 1
            ):
                self._fetch_backfill_page(
                    1,
                    summary,
                    reserve_seconds=self.config.deep_reserved_seconds,
                    allow_unordered=True,
                )
            snapshot = self._locate_cutoff_page(summary)
        except RuntimeLimitReached as exc:
            summary.status = "partial"
            summary.stop_reason = exc.reason
            return summary
        if snapshot is None:
            if summary.target_complete:
                return summary
            summary.status = "partial"
            summary.stop_reason = summary.stop_reason or "cutoff_not_located"
            return summary

        cutoff_page = snapshot.page
        gap = self._bumped_cutoff_probe
        while True:
            posts = self._within_window(snapshot.posts)
            clipped = len(posts) != len(snapshot.posts)
            # An older row between in-window IDs is not proof of a continuous
            # range. Persist only individual observations on this page.
            if clipped and snapshot.coverage_ordered and posts != snapshot.posts[:len(posts)]:
                summary.matched_posts += self._persist_collection_safe_eligible(posts)
                summary.status = "partial"
                summary.stop_reason = "recent_window_not_id_prefix"
                return summary
            if clipped and not posts:
                summary.target_complete = not gap and snapshot.coverage_ordered
                if not summary.target_complete:
                    summary.status = "partial"
                summary.stop_reason = "recent_window_reached"
                return summary
            eligible = self._eligible_posts(posts)
            if self.config.recent_first and (not snapshot.coverage_ordered or (gap and not eligible)):
                # An old bumped row may sit among fresh posts. Never make
                # this page an ID interval, an absence or an end-of-feed proof.
                gap = True
                summary.status = "partial"
                summary.stop_reason = "page_order_not_coverage_safe"
                summary.matched_posts += self._persist_collection_safe_eligible(posts)
                if snapshot.can_prove_last_page:
                    return summary
                try:
                    snapshot = self._fetch_backfill_page(
                        snapshot.page + 1, summary, reserve_seconds=self.config.deep_reserved_seconds,
                        allow_unordered=True,
                    )
                except RuntimeLimitReached as exc:
                    summary.stop_reason = exc.reason
                    return summary
                continue
            if not eligible:
                if clipped:
                    summary.target_complete = True
                    summary.stop_reason = "recent_window_reached"
                    return summary
                summary.status = "partial"
                summary.stop_reason = "cutoff_page_has_no_eligible_posts"
                return summary
            if not finalization_eligibility_is_id_suffix(
                posts, self.finalization_cutoff
            ):
                # Concurrent inserts can assign neighboring IDs a few seconds
                # out of timestamp order. Never let one still-live observed
                # post sit inside a finalized ID interval; retry after the
                # boundary moves.
                self.source_state.state_metadata["finalize_page_hint"] = cutoff_page
                summary.status = "partial"
                summary.stop_reason = "cutoff_page_eligibility_not_id_suffix"
                return summary

            preview = interval_from_posts(
                source_key=self.target.key,
                posts=eligible,
                checked_at=self.run_started_at,
            )
            rejoined_coverage = interval_reaches_older_coverage(
                preview,
                self._effective_coverage(),
            )
            committed = self._commit_finalized_page(posts)
            summary.matched_posts += count_qualifying(eligible, self.target)
            summary.committed_intervals += 1 if committed else 0

            if gap and (rejoined_coverage or snapshot.can_prove_last_page):
                summary.stop_reason = "ordered_pages_saved_with_gap"
                return summary
            if self.config.recent_only and (clipped or snapshot.can_prove_last_page):
                summary.target_complete = not gap
                summary.stop_reason = "recent_window_reached"
                return summary
            if not self.config.recent_only and not gap and self._mark_history_frontier_exhausted(snapshot, preview):
                summary.target_complete = True
                summary.stop_reason = "recent_frontier_exhausted"
                return summary
            if rejoined_coverage:
                summary.target_complete = True
                summary.stop_reason = (
                    "recent_coverage_rejoined" if committed else "already_covered"
                )
                return summary

            next_page = snapshot.page + 1
            try:
                snapshot = self._fetch_backfill_page(
                    next_page,
                    summary,
                    reserve_seconds=self.config.deep_reserved_seconds,
                    allow_unordered=True,
                )
            except RuntimeLimitReached as exc:
                summary.status = "partial"
                summary.target_complete = False
                summary.stop_reason = exc.reason
                return summary
            if not snapshot.coverage_ordered and not self.config.recent_first:
                summary.matched_posts += self._persist_collection_safe_eligible(
                    snapshot.posts
                )
                self.source_state.state_metadata["finalize_page_hint"] = cutoff_page
                summary.status = "partial"
                summary.target_complete = False
                summary.stop_reason = "page_order_not_coverage_safe"
                return summary

    def _run_historical_backfill(self) -> PhaseSummary:
        self._historical_phase_active = True
        try:
            return self._run_historical_backfill_impl()
        except CoverageChanged as exc:
            summary = self.summaries[-1]
            self._update_summary(
                summary,
                PageSnapshot(page=exc.page, posts=exc.posts),
            )
            summary.status = "partial"
            summary.target_complete = False
            summary.stop_reason = "absence_invalidated_reselect"
            self.source_state.state_metadata["history_page_hint"] = exc.page
            return summary
        except CoverageOrderUnsafe as exc:
            summary = self.summaries[-1]
            if self.config.recent_first:
                return self._probe_other_recent_gaps(summary, exc.snapshot)
            return self._continue_history_after_unordered_page(
                summary,
                exc.snapshot,
            )
        finally:
            self._historical_phase_active = False

    def _probe_other_recent_gaps(
        self, summary: PhaseSummary, first: PageSnapshot,
    ) -> PhaseSummary:
        """An unsafe first retry must not monopolize every scheduled scan.

        Keep its hint and partial status. Only a fresh ordered response inside
        the existing frontier can fill an interior gap. Never infer absence,
        completion, or an end of history from these optional requests.
        """
        summary.status = "partial"
        summary.target_complete = False
        summary.stop_reason = "page_order_not_coverage_safe"
        self.source_state.state_metadata["history_page_hint"] = first.page
        self.source_state.state_metadata["history_order_unsafe_page"] = first.page
        self.pending_absence = None
        self.absence_recheck_page = None
        summary.matched_posts += self._persist_collection_safe_eligible(first.posts)
        if not first.parse_complete:
            return summary

        ordered = sorted(self._effective_coverage(), key=lambda row: -row.newest_post_id)
        if len(ordered) < 2 or not self.coverage:
            return summary
        head = max(row.newest_post_id for row in self.coverage)
        floor = max(head - RECENT_COVERAGE_IDS + 1, min(row.oldest_post_id for row in self.coverage))
        visited = {page for phase in self.summaries for page in phase.pages}
        # Plan one small batch against a single set of ordered observations.
        # Combining a shifted reply with the preceding scan's tail can turn
        # one page of drift into a misleading speed for all remaining gaps.
        probes = []
        for newer, older in zip(ordered, ordered[1:]):
            high = newer.oldest_post_id - 1
            low = max(floor, older.newest_post_id + 1)
            if high < floor or len(probes) >= MAX_ALTERNATE_GAP_PAGES:
                break
            if low > high:
                continue
            page = self._interior_probe_page((low + high) // 2, summary.gap_probe_routes)
            if not page:
                continue
            if page in visited:
                counts = summary.gap_probe_routes
                counts["already_visited"] = counts.get("already_visited", 0) + 1
                continue
            visited.add(page)
            probes.append((page, low, high))

        for page, low, high in probes:
            if any(row.oldest_post_id <= low and row.newest_post_id >= high
                   for row in self.coverage):
                continue
            try:
                snapshot = self._fetch_backfill_page(page, summary, allow_unordered=True)
            except RuntimeLimitReached as exc:
                summary.stop_reason = exc.reason
                break
            except CoverageChanged as exc:
                self._update_summary(summary, PageSnapshot(page=exc.page, posts=exc.posts))
                self.source_state.state_metadata["history_page_hint"] = exc.page
                summary.stop_reason = "absence_invalidated_reselect"
                break

            summary.stop_reason = "recent_gaps_probed_after_unordered"
            if not snapshot.coverage_ordered:
                summary.matched_posts += self._persist_collection_safe_eligible([
                    post for post in snapshot.posts if low <= int(post.external_post_id) <= high
                ])
                if not snapshot.parse_complete:
                    break
                continue
            eligible = self._eligible_posts(snapshot.posts)
            ids = [int(post.external_post_id) for post in eligible]
            if not ids or min(ids) < floor or max(ids) > head:
                continue
            if not any(low <= post_id <= high for post_id in ids):
                continue
            if not finalization_eligibility_is_id_suffix(snapshot.posts, self.finalization_cutoff):
                summary.stop_reason = "history_page_eligibility_not_id_suffix"
                break
            committed = self._commit_finalized_page(snapshot.posts)
            if committed:
                summary.committed_intervals += 1
                summary.matched_posts += count_qualifying(eligible, self.target)
        return summary

    def _interior_probe_page(self, target_id: int, routes: Optional[Dict[str, int]] = None) -> int:
        """Estimate a request position only for an already bounded ID gap."""
        def route(reason, position=0):
            if routes is not None:
                routes[reason] = routes.get(reason, 0) + 1
            return position

        page = self._recent_gap_hint(target_id, 0)
        if page:
            return route("bracket", page)
        # Older gaps can fall just beyond the last page fetched today. Use
        # the median movement of recent ordered pages only when consistent.
        tail = sorted(self._recent_id_ranges.items())[-8:]
        if not self.observed_head_last_page:
            return route("no_verified_last_page")
        if len(tail) < 4:
            return route("too_few_ordered_pages")
        last, (low, high) = tail[-1]
        if target_id >= low:
            return route("no_bracket")
        # New posts during the scan can repeat a few IDs at adjacent page
        # edges. Keep the last page as the anchor, then take only disjoint
        # observations. Reject reversals, substantial overlap and short tails.
        for (_, (amin, amax)), (_, (bmin, bmax)) in zip(tail, tail[1:]):
            overlap = max(0, bmax - amin + 1)
            shorter = min(amax - amin + 1, bmax - bmin + 1)
            if amin <= bmin or amax <= bmax or 10 * overlap > shorter:
                return route("conflicting_bounds")
        anchors = [tail[-1]]
        for sample in reversed(tail[:-1]):
            if sample[1][0] > anchors[-1][1][1]:
                anchors.append(sample)
        if len(anchors) < 4:
            return route("too_few_disjoint_pages")
        anchors.reverse()
        steps = []
        for (a, (amin, amax)), (b, (bmin, bmax)) in zip(anchors, anchors[1:]):
            steps.append(((amax + amin) - (bmax + bmin)) / (2 * (b - a)))
        steps.sort()
        if steps[0] <= 0 or steps[-1] > 2 * steps[0]:
            return route("unstable_steps")
        distance = ((low + high) / 2 - target_id) / steps[len(steps) // 2]
        page = last + max(1, round(distance))
        if page > self.observed_head_last_page:
            return route("past_last_page")
        return route("spaced_tail" if len(anchors) < len(tail) else "ordered_tail", page)

    def _continue_history_after_unordered_page(
        self,
        summary: PhaseSummary,
        first_snapshot: PageSnapshot,
    ) -> PhaseSummary:
        """Use the remaining history window without inventing unsafe coverage.

        An unordered page still contains individually validated collection
        rows. Archive those rows, leave that page as a coverage gap, and scan
        older pages sequentially. Later ordered pages may safely advance their
        own coverage intervals; one bumped row must not discard the rest of
        the cycle's reserved history time.
        """

        summary.status = "partial"
        summary.target_complete = False
        summary.stop_reason = "page_order_not_coverage_safe"
        self.source_state.state_metadata["history_order_unsafe_page"] = (
            first_snapshot.page
        )
        # Scanning past this page is safe only when authoritative coverage
        # already exists on its newer side. Later ordered pages can then form
        # the older side of an explicit numeric gap. Without that upper
        # boundary, committing only older pages could make a later final-page
        # proof declare history complete while this page remains unchecked.
        first_post_ids = [
            int(post.external_post_id) for post in first_snapshot.posts
        ]
        has_newer_coverage = bool(first_post_ids) and any(
            interval.oldest_post_id > max(first_post_ids)
            for interval in self.coverage
        )
        if not has_newer_coverage:
            summary.matched_posts += self._persist_collection_safe_eligible(
                first_snapshot.posts
            )
            self.source_state.state_metadata["history_page_hint"] = (
                first_snapshot.page
            )
            return summary

        snapshot = first_snapshot
        committed_after_unsafe = False
        while True:
            page = snapshot.page
            eligible = self._eligible_posts(snapshot.posts)
            eligibility_safe = finalization_eligibility_is_id_suffix(
                snapshot.posts,
                self.finalization_cutoff,
            )
            if snapshot.coverage_ordered and eligible and not eligibility_safe:
                self.source_state.state_metadata["history_page_hint"] = page
                summary.stop_reason = "history_page_eligibility_not_id_suffix"
                break
            coverage_safe = (
                snapshot.coverage_ordered
                and bool(eligible)
                and eligibility_safe
            )

            if coverage_safe:
                preview = interval_from_posts(
                    source_key=self.target.key,
                    posts=eligible,
                    checked_at=self.run_started_at,
                )
                rejoined_coverage = interval_reaches_older_coverage(
                    preview,
                    self._effective_coverage(),
                )
                committed = self._commit_finalized_page(snapshot.posts)
                summary.matched_posts += count_qualifying(eligible, self.target)
                summary.committed_intervals += 1 if committed else 0
                committed_after_unsafe = (
                    committed_after_unsafe or committed is not None
                )
                self.source_state.backfill_anchor_post_id = str(
                    min(int(post.external_post_id) for post in eligible)
                )
                self.source_state.backfill_anchor_created_at = min(
                    eligible,
                    key=lambda post: int(post.external_post_id),
                ).created_at
                if self._mark_history_frontier_exhausted(snapshot, preview):
                    self.source_state.state_metadata["history_page_hint"] = page
                    summary.stop_reason = (
                        "history_frontier_exhausted_with_unordered_gap"
                    )
                    break
                if rejoined_coverage:
                    self.source_state.state_metadata["history_page_hint"] = (
                        first_snapshot.page
                    )
                    summary.stop_reason = "coverage_rejoined_after_unordered_gap"
                    break
            else:
                summary.matched_posts += self._persist_collection_safe_eligible(
                    snapshot.posts
                )

            if snapshot.can_prove_last_page:
                self.source_state.state_metadata["history_page_hint"] = page
                summary.stop_reason = "unordered_final_page_checked"
                break

            next_page = page + 1
            self.source_state.state_metadata["history_page_hint"] = next_page
            try:
                snapshot = self._fetch_backfill_page(
                    next_page,
                    summary,
                    allow_unordered=True,
                )
            except CoverageChanged as exc:
                self._update_summary(
                    summary,
                    PageSnapshot(page=exc.page, posts=exc.posts),
                )
                self.source_state.state_metadata["history_page_hint"] = exc.page
                summary.stop_reason = "absence_invalidated_reselect"
                break
            except RuntimeLimitReached as exc:
                summary.stop_reason = f"unordered_continuation_{exc.reason}"
                break

        if committed_after_unsafe:
            # The unsafe page remains the newest unresolved work item even if
            # ordered pages behind it were safely committed.
            self.source_state.state_metadata["history_page_hint"] = (
                first_snapshot.page
            )
        return summary

    def _run_historical_backfill_impl(self) -> PhaseSummary:
        summary = PhaseSummary(run_type="backfill_history")
        self.summaries.append(summary)

        # These hints belonged to the former gap/frontier fairness rotation.
        # Remove them as each source next runs so operational state cannot
        # imply that the retired priority policy is still active.
        self.source_state.state_metadata.pop("history_target_mode", None)
        self.source_state.state_metadata.pop("history_gap_cursor", None)
        self.pending_absence = None
        self.absence_recheck_page = None
        probed_gaps = set()
        while True:
            effective_coverage = self._effective_coverage()
            target_id, target_kind = select_history_target(effective_coverage)
            if self.config.recent_first and target_kind in {"frontier", "bootstrap"}:
                # Keep established intervals, repair interior gaps only.
                # A previous gap may have been closed in this same pass.
                summary.target_complete = False
                summary.stop_reason = "historical_extension_paused"
                return summary
            frontier_exhausted = is_truthy(
                str(
                    self.source_state.state_metadata.get(
                        "history_frontier_exhausted", False
                    )
                )
            )
            if (
                effective_coverage
                and frontier_exhausted
                and target_kind != "gap"
            ):
                # A proven physical end leaves only gaps as valid work. Never
                # report completion while any newer gap remains.
                target_id, target_kind = None, "complete"
            if target_kind == "complete":
                summary.target_complete = True
                summary.stop_reason = "history_complete"
                return summary

            default_page = positive_int(
                self.source_state.state_metadata.get("finalize_page_hint"),
                default=1,
            ) + 1
            page_hint = positive_int(
                self.source_state.state_metadata.get("history_page_hint"),
                default=default_page,
            )
            if self.config.recent_first and target_kind == "gap" and target_id not in probed_gaps:
                # A later gap can be dozens of pages away from the last
                # repair. Use a valid bracket once per target. A repeat
                # attempt keeps the ordinary recheck hint.
                probed_gaps.add(target_id)
                page_hint = self._recent_gap_hint(target_id, page_hint)
            try:
                if target_id is None:
                    snapshot = self._fetch_backfill_page(page_hint, summary)
                else:
                    snapshot = self._locate_post_id_page(
                        target_id=target_id,
                        page_hint=page_hint,
                        summary=summary,
                    )
            except RuntimeLimitReached as exc:
                summary.status = "partial"
                summary.stop_reason = exc.reason
                return summary
            if snapshot is None:
                summary.status = "partial"
                summary.target_complete = False
                summary.stop_reason = (
                    summary.stop_reason or "history_target_not_located"
                )
                return summary

            page = snapshot.page
            while True:
                eligible = self._eligible_posts(snapshot.posts)
                if eligible:
                    if not finalization_eligibility_is_id_suffix(
                        snapshot.posts, self.finalization_cutoff
                    ):
                        self.source_state.state_metadata["history_page_hint"] = page
                        summary.status = "partial"
                        summary.target_complete = False
                        summary.stop_reason = (
                            "history_page_eligibility_not_id_suffix"
                        )
                        return summary
                    preview = interval_from_posts(
                        source_key=self.target.key,
                        posts=eligible,
                        checked_at=self.run_started_at,
                    )
                    rejoined_coverage = interval_reaches_older_coverage(
                        preview,
                        self._effective_coverage(),
                    )
                    committed = self._commit_finalized_page(snapshot.posts)
                    absence_recorded, deleted_posts = (
                        self._record_pending_absence(snapshot)
                    )
                    summary.matched_posts += count_qualifying(
                        eligible, self.target
                    )
                    summary.committed_intervals += 1 if committed else 0
                    summary.confirmed_absences += 1 if absence_recorded else 0
                    summary.deleted_posts += deleted_posts
                    summary.target_complete = True
                    summary.stop_reason = (
                        f"{target_kind or 'frontier'}_checked"
                        if committed
                        else "already_covered"
                    )
                    self.source_state.backfill_anchor_post_id = str(
                        min(int(post.external_post_id) for post in eligible)
                    )
                    self.source_state.backfill_anchor_created_at = min(
                        eligible, key=lambda post: int(post.external_post_id)
                    ).created_at
                    frontier_was_exhausted = self._mark_history_frontier_exhausted(
                        snapshot, preview
                    )
                    if absence_recorded:
                        summary.stop_reason = "verified_absence_recorded"
                        return summary
                    if self.absence_recheck_page is not None:
                        self.source_state.state_metadata[
                            "history_page_hint"
                        ] = self.absence_recheck_page
                        summary.target_complete = False
                        summary.status = "partial"
                        summary.stop_reason = "absence_evidence_needs_recheck"
                        return summary
                    if frontier_was_exhausted:
                        self.source_state.state_metadata["history_page_hint"] = page
                        summary.stop_reason = "history_frontier_exhausted"
                        return summary
                    if rejoined_coverage:
                        # The selected newest gap is now connected to its older
                        # completed interval. Start the next target near the
                        # following page instead of rereading covered history.
                        self.source_state.state_metadata["history_page_hint"] = (
                            page + 1
                        )
                        summary.stop_reason = "history_coverage_rejoined"
                        break

                next_page = page + 1
                self.source_state.state_metadata["history_page_hint"] = next_page
                page = next_page
                try:
                    snapshot = self._fetch_backfill_page(page, summary)
                except RuntimeLimitReached as exc:
                    summary.status = "partial"
                    summary.target_complete = False
                    summary.stop_reason = exc.reason
                    return summary

    def _recent_gap_hint(self, target_id: Optional[int], fallback: int) -> int:
        """Use this scan's ID bracket instead of a page saved hours ago.

        A bracket does not prove continuity or absence. Overlapping or drifting
        page bounds fall back to ordinary history search. Do not extrapolate
        into the unobserved frontier.
        """
        if target_id is None:
            return fallback
        above, below, contains = [], [], []
        for page, (oldest, newest) in self._recent_id_ranges.items():
            if oldest > target_id:
                above.append(page)
            elif newest < target_id:
                below.append(page)
            else:
                contains.append(page)
        upper = max(above, default=0)
        lower = min(below, default=0)
        if len(contains) == 1 and upper < contains[0] and (not lower or contains[0] < lower):
            return contains[0]
        if not contains and 0 < upper < lower:
            return (upper + lower) // 2
        return fallback

    def _locate_cutoff_page(
        self,
        summary: PhaseSummary,
    ) -> Optional[PageSnapshot]:
        page = positive_int(
            self.source_state.state_metadata.get("finalize_page_hint"), default=1
        )
        newer_bound = 0
        older_bound: Optional[int] = None
        step = 1
        visited: Dict[int, PageSnapshot] = {}

        while True:
            # This hint is non-authoritative. Saving the next probe before the
            # fetch lets a deadline stop resume the search instead of
            # restarting from the old page every cycle.
            self.source_state.state_metadata["finalize_page_hint"] = page
            if page in visited:
                summary.stop_reason = "cutoff_search_stalled"
                self.source_state.state_metadata["finalize_page_hint"] = page
                return None
            try:
                snapshot = self._fetch_backfill_page(
                    page,
                    summary,
                    reserve_seconds=self.config.deep_reserved_seconds,
                    allow_unordered=True,
                )
            except BackfillPageClamped as exc:
                # A board younger than the finalization window has no cutoff
                # page yet. Use the clamped response only as non-authoritative
                # proof that the physical final page is still too new. It must
                # never flow into a coverage commit.
                self.source_state.state_metadata["finalize_page_hint"] = (
                    exc.rendered_page
                )
                if (
                    exc.coverage_ordered
                    and not self._eligible_posts(exc.posts)
                ):
                    if self._bumped_cutoff_probe:
                        summary.status = "partial"
                        summary.stop_reason = "page_order_not_coverage_safe"
                        return None
                    summary.target_complete = True
                    summary.stop_reason = "no_finalizable_posts"
                    return None
                raise
            visited[page] = snapshot
            eligible = self._eligible_posts(snapshot.posts)
            eligible_count = len(eligible)

            if not snapshot.coverage_ordered and eligible_count > 0 and not self.config.recent_first:
                summary.matched_posts += self._persist_collection_safe_eligible(snapshot.posts)
                summary.stop_reason = "page_order_not_coverage_safe"
                self.source_state.state_metadata["finalize_page_hint"] = page
                return None

            if (
                self.config.recent_first
                and not snapshot.coverage_ordered
                and eligible_count == 1
                and not snapshot.can_prove_last_page
                and int(eligible[0].external_post_id) < int(snapshot.posts[-1].external_post_id)
            ):
                # A lone old entry promoted above a newer tail is not the
                # ordinary time boundary. Save it without proving an interval,
                # then keep locating the boundary by exponential search.
                self._bumped_cutoff_probe = True
                summary.status = "partial"
                summary.stop_reason = "page_order_not_coverage_safe"
                summary.matched_posts += self._persist_collection_safe_eligible(snapshot.posts)
                eligible_count = 0
            if 0 < eligible_count < len(snapshot.posts):
                self.source_state.state_metadata["finalize_page_hint"] = page
                return snapshot
            if eligible_count == 0:
                newer_bound = max(newer_bound, page)
                if older_bound is not None:
                    if older_bound - newer_bound <= 1:
                        cached_older = visited.get(older_bound)
                        if cached_older is not None:
                            self.source_state.state_metadata[
                                "finalize_page_hint"
                            ] = older_bound
                            return cached_older
                        page = older_bound
                    else:
                        page = (newer_bound + older_bound) // 2
                else:
                    page += step
                    step *= 2
                continue

            older_bound = page if older_bound is None else min(older_bound, page)
            if page == 1 or (newer_bound and older_bound - newer_bound <= 1):
                self.source_state.state_metadata["finalize_page_hint"] = page
                return snapshot
            if newer_bound:
                page = (newer_bound + older_bound) // 2
            else:
                page = max(1, page - step)
                step *= 2

    def _locate_post_id_page(
        self,
        *,
        target_id: int,
        page_hint: int,
        summary: PhaseSummary,
    ) -> Optional[PageSnapshot]:
        page = page_hint
        newer_bound = 0
        older_bound: Optional[int] = None
        step = 1
        visited: Dict[int, PageSnapshot] = {}

        while True:
            self.source_state.state_metadata["history_page_hint"] = page
            if page in visited:
                summary.stop_reason = "history_search_stalled"
                self.source_state.state_metadata["history_page_hint"] = page
                return None
            snapshot = self._fetch_backfill_page(page, summary)
            visited[page] = snapshot
            post_ids = [int(post.external_post_id) for post in snapshot.posts]
            oldest_id = min(post_ids)
            newest_id = max(post_ids)
            if (
                target_id < oldest_id
                and self.observed_head_last_page is not None
                and self.observed_head_last_page >= snapshot.page
                and snapshot.can_prove_last_page
            ):
                # The target is older than every post exposed by the board.
                # Return the verified final page so an already-persisted
                # coverage interval can restore a lost exhaustion marker
                # without probing an out-of-range page.
                self.source_state.state_metadata["history_page_hint"] = page
                summary.stop_reason = "history_target_past_final_page"
                return snapshot
            if oldest_id <= target_id <= newest_id:
                self.source_state.state_metadata["history_page_hint"] = page
                return snapshot

            if oldest_id > target_id:
                newer_bound = max(newer_bound, page)
                if older_bound is not None:
                    if older_bound - newer_bound <= 1:
                        cached_older = visited.get(older_bound)
                        if cached_older is not None:
                            return self._finish_between_pages(
                                target_id=target_id,
                                newer_page=newer_bound,
                                older_page=older_bound,
                                visited=visited,
                                summary=summary,
                            )
                        page = older_bound
                        continue
                    page = (newer_bound + older_bound) // 2
                else:
                    page += step
                    step *= 2
            else:
                older_bound = page if older_bound is None else min(older_bound, page)
                if page == 1:
                    summary.stop_reason = "history_target_newer_than_board"
                    return None
                if newer_bound:
                    if older_bound - newer_bound <= 1:
                        cached_older = visited.get(older_bound)
                        if cached_older is not None:
                            return self._finish_between_pages(
                                target_id=target_id,
                                newer_page=newer_bound,
                                older_page=older_bound,
                                visited=visited,
                                summary=summary,
                            )
                        page = older_bound
                        continue
                    page = (newer_bound + older_bound) // 2
                else:
                    page = max(1, page - step)
                    step *= 2

    def _finish_between_pages(
        self,
        *,
        target_id: int,
        newer_page: int,
        older_page: int,
        visited: Dict[int, PageSnapshot],
        summary: PhaseSummary,
    ) -> PageSnapshot:
        """Return the older page and retain only strong missing-ID evidence."""
        newer_before = visited[newer_page]
        older = visited[older_page]
        newer_after: Optional[PageSnapshot] = None
        if (
            newer_before.fetch_order < older.fetch_order
        ):
            # Re-fetch the leading page after the trailing page. Exact ID
            # stability closes the deletion-shift hole left by a one-way
            # sweep: a live target moving into the first page is then seen.
            # Persist the safe restart point before the request so a deadline
            # cannot leave the next cycle starting in the wrong order.
            self.source_state.state_metadata["history_page_hint"] = newer_page
            newer_after = self._fetch_backfill_page(newer_page, summary)

        self.pending_absence = (
            self._build_absence_evidence(
                target_id=target_id,
                newer_before=newer_before,
                older=older,
                newer_after=newer_after,
            )
            if newer_after is not None
            else None
        )
        self.absence_recheck_page = (
            None if self.pending_absence else newer_page
        )
        # A newer-then-older observation is required because new head posts
        # can otherwise shift an existing boundary row out of both snapshots.
        # Reposition the next attempt when the current order cannot prove it.
        self.source_state.state_metadata["history_page_hint"] = (
            older_page if self.pending_absence else newer_page
        )
        summary.stop_reason = (
            "history_target_between_pages_verified"
            if self.pending_absence
            else "history_target_between_pages_unverified"
        )
        return older

    def _build_absence_evidence(
        self,
        *,
        target_id: int,
        newer_before: PageSnapshot,
        older: PageSnapshot,
        newer_after: PageSnapshot,
    ) -> Optional[CoverageAbsence]:
        if (
            older.page != newer_before.page + 1
            or newer_after.page != newer_before.page
            or not newer_before.navigation_valid
            or not older.navigation_valid
            or not newer_after.navigation_valid
            or newer_before.current_page != newer_before.page
            or older.current_page != older.page
            or newer_after.current_page != newer_after.page
            or newer_before.last_page is None
            or newer_before.last_page != older.last_page
            or newer_before.last_page != newer_after.last_page
            or newer_before.fetch_order <= 0
            or not (
                newer_before.fetch_order
                < older.fetch_order
                < newer_after.fetch_order
            )
        ):
            return None

        before_ids = tuple(
            int(post.external_post_id) for post in newer_before.posts
        )
        after_ids = tuple(
            int(post.external_post_id) for post in newer_after.posts
        )
        if before_ids != after_ids:
            return None

        newer_boundary = min(
            newer_after.posts, key=lambda post: int(post.external_post_id)
        )
        older_boundary = max(
            older.posts, key=lambda post: int(post.external_post_id)
        )
        newer_boundary_id = int(newer_boundary.external_post_id)
        older_boundary_id = int(older_boundary.external_post_id)
        if not older_boundary_id < target_id < newer_boundary_id:
            return None
        if any(
            int(post.external_post_id) == target_id
            for post in (
                *newer_before.posts,
                *older.posts,
                *newer_after.posts,
            )
        ):
            return None
        if (
            parse_datetime(newer_boundary.created_at) > self.finalization_cutoff
            or parse_datetime(older_boundary.created_at) > self.finalization_cutoff
        ):
            return None

        return CoverageAbsence(
            source_key=self.target.key,
            post_id=target_id,
            newer_page=newer_after.page,
            older_page=older.page,
            newer_boundary_post_id=newer_boundary_id,
            older_boundary_post_id=older_boundary_id,
            checked_at=self.run_started_at,
            created_at=self.run_started_at,
            updated_at=self.run_started_at,
        )

    def _fetch_backfill_page(
        self,
        page: int,
        summary: PhaseSummary,
        reserve_seconds: float = 0.0,
        allow_unordered: bool = False,
    ) -> PageSnapshot:
        try:
            snapshot = self._fetch_page(
                page,
                BACKFILL_PHASE,
                reserve_seconds=reserve_seconds,
            )
        except RuntimeLimitReached as exc:
            summary.status = "partial"
            summary.stop_reason = exc.reason
            raise
        self._update_summary(summary, snapshot)
        if self.config.recent_first and summary.run_type in {"finalize_recent", "backfill_history"}:
            self._recent_seen_ids.update(
                int(post.external_post_id) for post in self._eligible_posts(self._within_window(snapshot.posts))
            )
            self._recent_id_ranges.pop(page, None)
            if snapshot.coverage_ordered and snapshot.navigation_valid and snapshot.posts:
                ids = [int(post.external_post_id) for post in snapshot.posts]
                self._recent_id_ranges[page] = min(ids), max(ids)
        if not allow_unordered and not snapshot.coverage_ordered:
            raise CoverageOrderUnsafe(snapshot)
        return snapshot

    def _fetch_page(
        self,
        page: int,
        phase: str,
        *,
        reserve_seconds: float = 0.0,
    ) -> PageSnapshot:
        url = self.target.list_url_template.format(page=page)
        html = ""
        request_slot = None
        last_timeout: Optional[CrawlTimeoutError] = None
        all_transient_attempts_timed_out = True
        for attempt in range(1, self.config.transient_fetch_attempts + 1):
            remaining_for_request = (
                self.runtime.remaining_seconds(phase) - max(0.0, reserve_seconds)
            )
            spacing_guard = self.runtime.next_request_delay_seconds()
            if remaining_for_request <= spacing_guard + 1.0:
                if last_timeout is not None and all_transient_attempts_timed_out:
                    raise last_timeout
                raise RuntimeLimitReached(
                    scope="phase" if reserve_seconds > 0 else (
                        "cycle" if phase == BACKFILL_PHASE else "phase"
                    ),
                    reason=(
                        "deep_time_reservation"
                        if reserve_seconds > 0
                        else "request_timeout_budget"
                    ),
                    phase=phase,
                )
            try:
                request_slot = self.runtime.acquire_request(phase)
            except RuntimeLimitReached:
                if last_timeout is not None and all_transient_attempts_timed_out:
                    raise last_timeout
                raise
            remaining_for_request = (
                self.runtime.remaining_seconds(phase) - max(0.0, reserve_seconds)
            )
            if remaining_for_request <= 1.0:
                if last_timeout is not None and all_transient_attempts_timed_out:
                    raise last_timeout
                raise RuntimeLimitReached(
                    scope="phase" if reserve_seconds > 0 else (
                        "cycle" if phase == BACKFILL_PHASE else "phase"
                    ),
                    reason=(
                        "deep_time_reservation"
                        if reserve_seconds > 0
                        else "request_timeout_budget"
                    ),
                    phase=phase,
                )
            timeout_seconds = min(30.0, remaining_for_request)

            try:
                html = self.fetcher(url, timeout_seconds)
                break
            except CrawlBlockedError as exc:
                self.block_response = exc.block_response
                self.runtime.block(str(exc))
                raise AssertionError("CycleRuntime.block always raises")
            except CrawlTimeoutError as exc:
                last_timeout = exc
                if attempt >= self.config.transient_fetch_attempts:
                    if not all_transient_attempts_timed_out:
                        raise CrawlTransientError(str(exc)) from exc
                    raise
            except CrawlTransientError:
                all_transient_attempts_timed_out = False
                if attempt >= self.config.transient_fetch_attempts:
                    raise
            finally:
                self.runtime.complete_request()

        if request_slot is None:
            raise AssertionError("A page fetch must reserve at least one request slot")

        parser = DcinsideListParser(
            base_url=self.target.board_url,
            now=self.cycle_started_at,
            min_upvotes=self.target.min_upvotes,
            min_comments=self.target.min_comments,
            policy=self.target.policy,
            subject_cell_mode=self.target.subject_cell_mode,
            subject_rules=self.target.subject_rules,
            requested_page=page,
            expected_board_id=self.target_board_id,
        )
        parser.feed(html)
        parser.close()
        if not parser.diagnostics.is_collection_safe:
            details = "; ".join(error.message for error in parser.diagnostics.errors[:3])
            raise CrawlSourceError(
                "Page had no safely isolatable collection result "
                f"(page={page}, candidates={parser.diagnostics.candidate_rows}, "
                f"parsed={parser.diagnostics.parsed_rows}, "
                f"unique_canonical_ids={parser.diagnostics.has_unique_canonical_ids}, "
                f"strictly_descending={parser.diagnostics.ids_strictly_descending}, "
                f"coverage_ordered={parser.diagnostics.ids_coverage_ordered}): {details}"
            )
        navigation = parser.navigation_diagnostics
        pagination_clamped = navigation_is_clamped_to_earlier_page(
            navigation,
            requested_page=page,
        )
        if phase == BACKFILL_PHASE and not navigation.is_valid:
            if pagination_clamped:
                assert navigation.current_page is not None
                raise BackfillPageClamped(
                    requested_page=page,
                    rendered_page=navigation.current_page,
                    board_id=navigation.expected_board_id or self.target_board_id,
                    posts=parser.posts,
                    coverage_ordered=parser.diagnostics.is_coverage_safe,
                )
            details = "; ".join(
                f"{error.code}: {error.message}"
                for error in navigation.errors[:3]
            )
            if not details:
                details = (
                    "pagination container/current-page evidence is missing or ambiguous"
                )
            raise CrawlSourceError(
                "Backfill pagination could not be safely verified "
                f"(requested_page={page}, rendered_page={navigation.current_page}, "
                f"board_id={navigation.expected_board_id!r}): {details}"
            )

        self._invalidate_observed_absences(page, self._within_window(parser.posts))

        if (
            page == 1
            and navigation.is_valid
            and navigation.last_page is not None
        ):
            self.observed_head_last_page = navigation.last_page

        return PageSnapshot(
            page=page,
            posts=parser.posts,
            fetch_order=request_slot.request_number,
            coverage_ordered=parser.diagnostics.is_coverage_safe,
            navigation_valid=navigation.is_valid,
            parse_complete=parser.diagnostics.is_complete,
            current_page=navigation.current_page,
            last_page=navigation.last_page,
            can_prove_last_page=navigation.can_prove_last_page,
            pagination_clamped=pagination_clamped,
        )

    def _invalidate_observed_absences(
        self, page: int, posts: Sequence[DcinsidePost]
    ) -> None:
        if not posts:
            return
        observed_ids = {int(post.external_post_id) for post in posts}
        if self.mode == CYCLE_MODE_HOT and self.absence_repository:
            self.coverage_absences = self.absence_repository.load_matching(
                self.target.key,
                observed_ids,
            )
        if not self.coverage_absences:
            return
        invalidated = [
            absence
            for absence in self.coverage_absences
            if absence.post_id in observed_ids
        ]
        if invalidated and self.client:
            invalidated_ids = {absence.post_id for absence in invalidated}
            update_finalized_posts(
                self.client,
                self.target,
                [
                    asdict(post)
                    for post in posts
                    if int(post.external_post_id) in invalidated_ids
                ],
                self.run_started_at,
            )
        for absence in invalidated:
            if self.absence_repository:
                self.absence_repository.delete(
                    absence.source_key, absence.post_id
                )
        invalidated_ids = {absence.post_id for absence in invalidated}
        self.coverage_absences = [
            absence
            for absence in self.coverage_absences
            if absence.post_id not in invalidated_ids
        ]
        if invalidated and self._historical_phase_active:
            raise CoverageChanged(page, posts)

    def _within_window(self, posts: Sequence[DcinsidePost]) -> Sequence[DcinsidePost]:
        if self.recent_floor is None:
            return posts
        return [post for post in posts if parse_datetime(post.created_at) >= self.recent_floor]

    def _eligible_posts(self, posts: Sequence[DcinsidePost]) -> List[DcinsidePost]:
        # Cutoff search needs to distinguish rows too old from rows too new.
        # Apply the lower boundary only when consuming a located page.
        return [
            post
            for post in posts
            if parse_datetime(post.created_at) <= self.finalization_cutoff
        ]

    def _persist_collection_safe_eligible(
        self,
        posts: Sequence[DcinsidePost],
    ) -> int:
        """Archive qualifying rows without creating authoritative coverage."""

        eligible = self._eligible_posts(self._within_window(posts))
        matched = count_qualifying(eligible, self.target)
        if not self.client or not eligible:
            return matched
        self._persist_finalized(eligible)
        return matched

    def _persist_finalized(self, eligible):
        rows = [asdict(post) for post in eligible]
        if self.curate_new_posts:
            existing = stage_observations(self.client, self.target, rows, self.run_started_at)
            upsert_posts(self.client, self.target, existing, self.run_started_at)
        else:
            update_finalized_posts(self.client, self.target, rows, self.run_started_at)

    def _commit_finalized_page(
        self,
        posts: Sequence[DcinsidePost],
    ) -> Optional[CoverageInterval]:
        if not finalization_eligibility_is_id_suffix(
            posts, self.finalization_cutoff
        ):
            raise ValueError(
                "Finalized coverage requires eligible posts to be an ID suffix."
            )
        eligible = self._eligible_posts(posts)
        if not eligible:
            return None

        interval = interval_from_posts(
            source_key=self.target.key,
            posts=eligible,
            checked_at=self.run_started_at,
        )
        if interval_is_covered(interval, self.coverage):
            return None

        if self.client:
            # Archive writes must succeed before coverage advances. Partial
            # duplicate post writes are safe because posts are idempotent.
            self._persist_finalized(eligible)
        committed = interval

        if self.coverage_repository:
            committed = self.coverage_repository.record_scanned(
                committed,
                existing=self.coverage,
            )
        merge_result = merge_scanned_interval(self.coverage, committed)
        superseded_keys = {item.key for item in merge_result.superseded}
        self.coverage = [
            item for item in self.coverage if item.key not in superseded_keys
        ]
        self.coverage.append(merge_result.merged)
        return merge_result.merged

    def _effective_coverage(self) -> List[CoverageInterval]:
        return normalize_effective_coverage(
            self.coverage,
            self.coverage_absences,
        )

    def _record_pending_absence(
        self,
        snapshot: PageSnapshot,
    ) -> tuple[Optional[CoverageAbsence], int]:
        absence = self.pending_absence
        if absence is None or absence.older_page != snapshot.page:
            return None, 0
        if not (
            contains_post_id(self.coverage, absence.newer_boundary_post_id)
            and contains_post_id(self.coverage, absence.older_boundary_post_id)
        ):
            # Both sides must already be authoritative finalized coverage.
            self.pending_absence = None
            return None, 0

        if any(
            item.post_id == absence.post_id for item in self.coverage_absences
        ):
            self.pending_absence = None
            return None, 0
        if self.absence_repository:
            absence = self.absence_repository.record(absence)
        deleted_posts = 0
        if self.client:
            deleted_posts = mark_posts_deleted(
                self.client,
                self.target,
                [absence.post_id],
            )
        self.coverage_absences.append(absence)
        self.pending_absence = None
        return absence, deleted_posts

    def _sync_confirmed_deletions(self) -> int:
        if not self.client or not self.coverage_absences:
            return 0
        return mark_posts_deleted(
            self.client,
            self.target,
            [absence.post_id for absence in self.coverage_absences],
        )

    def _update_summary(self, summary: PhaseSummary, snapshot: PageSnapshot) -> None:
        summary.scanned_pages += 1
        summary.scanned_posts += len(snapshot.posts)
        summary.pages.append(snapshot.page)
        if not snapshot.coverage_ordered:
            if snapshot.page not in summary.unordered_pages:
                summary.unordered_pages.append(snapshot.page)
            reason = "incomplete_parse"
            if snapshot.parse_complete:
                ids = [int(post.external_post_id) for post in snapshot.posts]
                edges = ids[0] == max(ids) and ids[-1] == min(ids)
                reason = "interior_disorder" if edges else "edge_disorder"
            counts = summary.unverified_responses
            counts[reason] = counts.get(reason, 0) + 1
        oldest = canonical_utc(snapshot.oldest_created_at)
        if not summary.oldest_seen_at or oldest < summary.oldest_seen_at:
            summary.oldest_seen_at = oldest

    def _record_summary(self, summary: PhaseSummary) -> None:
        if not self.client:
            return
        record_run(
            self.client,
            target=self.target,
            status=summary.status,
            scanned_pages=summary.scanned_pages,
            scanned_posts=summary.scanned_posts,
            matched_posts=summary.matched_posts,
            run_started_at=self.run_started_at,
            error_message=summary.stored_diagnostic(),
            ensure_source=False,
            run_type=summary.run_type,
        )

    def _mark_history_frontier_exhausted(
        self,
        snapshot: PageSnapshot,
        covered_interval: CoverageInterval,
    ) -> bool:
        """Persist only proof that combines fresh head and final-page evidence."""
        if (
            self.observed_head_last_page is None
            or self.observed_head_last_page < snapshot.page
            or not snapshot.navigation_valid
            or not snapshot.can_prove_last_page
            or snapshot.current_page != snapshot.page
            or snapshot.last_page != snapshot.page
            or not interval_is_covered(covered_interval, self.coverage)
        ):
            return False

        self.source_state.state_metadata["history_frontier_exhausted"] = True
        self.source_state.state_metadata["history_last_page"] = snapshot.page
        return True

    def _restore_block_cooldown_from_runs(self) -> None:
        """Recover fail-closed cooldown state from a successfully logged block."""
        if not self.client:
            return

        saved_until = parse_optional_datetime(self.source_state.blocked_until)
        if saved_until and saved_until > self.cycle_started_at:
            return

        with d1_usage_label(self.client, "run.log"):
            rows = self.client.query(
                """
                SELECT started_at, finished_at
                FROM crawl_runs
                WHERE source_key = ?
                  AND status = 'blocked'
                ORDER BY id DESC
                LIMIT 1
                """,
                [self.target.key],
            )
        if not rows:
            return

        blocked_at = parse_optional_datetime(
            str(rows[0].get("finished_at") or rows[0].get("started_at") or "")
        )
        if not blocked_at:
            return

        retry_succeeded_at = parse_optional_datetime(
            str(self.source_state.state_metadata.get("block_retry_succeeded_at") or "")
        )
        if retry_succeeded_at and retry_succeeded_at > blocked_at:
            return

        recovered_until = blocked_at + timedelta(
            hours=self.config.block_cooldown_hours
        )
        if recovered_until > self.cycle_started_at:
            self.source_state.blocked_until = canonical_utc(recovered_until)

    def _mark_active_phase(self, status: str, reason: str) -> None:
        if not self.summaries:
            return
        active = self.summaries[-1]
        active.status = status
        active.stop_reason = reason[:500]

    def _record_block(self, reason: str, summaries: Sequence[PhaseSummary]) -> None:
        timestamp = utc_now()
        blocked_at = parse_optional_datetime(timestamp) or datetime.now(timezone.utc)
        self.source_state.last_blocked_at = canonical_utc(blocked_at)
        self.source_state.last_block_reason = reason[:500]
        self.source_state.blocked_until = canonical_utc(
            blocked_at + timedelta(hours=self.config.block_cooldown_hours)
        )
        if self.client:
            try:
                save_source_state(self.client, self.source_state)
            except Exception as exc:
                self.persistence_warnings.append(f"Could not save block cooldown: {exc}")
            try:
                record_run(
                    self.client,
                    target=self.target,
                    status="blocked",
                    scanned_pages=sum(item.scanned_pages for item in summaries),
                    scanned_posts=sum(item.scanned_posts for item in summaries),
                    matched_posts=sum(item.matched_posts for item in summaries),
                    run_started_at=self.run_started_at,
                    error_message=reason,
                    ensure_source=False,
                    run_type="crawl_cycle",
                )
            except Exception as exc:
                self.persistence_warnings.append(f"Could not record blocked run: {exc}")

    def _record_failure(self, reason: str, summaries: Sequence[PhaseSummary]) -> None:
        if self.client:
            try:
                record_run(
                    self.client,
                    target=self.target,
                    status="failed",
                    scanned_pages=sum(item.scanned_pages for item in summaries),
                    scanned_posts=sum(item.scanned_posts for item in summaries),
                    matched_posts=sum(item.matched_posts for item in summaries),
                    run_started_at=self.run_started_at,
                    error_message=reason,
                    ensure_source=False,
                    run_type="crawl_cycle",
                )
            except Exception as exc:
                self.persistence_warnings.append(f"Could not record failed run: {exc}")

    def _result(
        self,
        status: str,
        summaries: Sequence[PhaseSummary],
        error: str = "",
    ) -> Dict[str, object]:
        result: Dict[str, object] = {
            "target": self.target.key,
            "mode": self.mode,
            "status": status,
            "persisted": bool(self.client),
            "cycle_started_at": self.run_started_at,
            "hot_cutoff": canonical_utc(self.hot_cutoff),
            "finalization_cutoff": canonical_utc(self.finalization_cutoff),
            "source_requests": self.runtime.request_count,
            "blocked_reason": self.runtime.blocked_reason or "",
            "persistence_warnings": self.persistence_warnings,
            "error": error,
            "phases": [asdict(item) for item in summaries],
        }
        if status == "blocked" and self.block_response:
            result["block_response"] = self.block_response
        if (self.config.recent_first and self.mode == CYCLE_MODE_BACKFILL and self.client
                and status in {"partial", "completed"} and self.coverage):
            result["recent_coverage"] = recent_coverage_sample(
                self.coverage, self.coverage_absences, self._recent_seen_ids
            )
        if self.client:
            usage = d1_usage_summary(self.client, self._d1_usage_start)
            if usage is not None:
                result["d1_usage"] = usage
        return result


def interval_from_posts(
    *,
    source_key: str,
    posts: Sequence[DcinsidePost],
    checked_at: str,
) -> CoverageInterval:
    if not posts:
        raise ValueError("Cannot create coverage from an empty post sequence")
    ordered = sorted(posts, key=lambda post: int(post.external_post_id))
    return CoverageInterval(
        source_key=source_key,
        oldest_post_id=int(ordered[0].external_post_id),
        newest_post_id=int(ordered[-1].external_post_id),
        oldest_created_at=ordered[0].created_at,
        newest_created_at=ordered[-1].created_at,
        checked_at=checked_at,
        created_at=checked_at,
        updated_at=checked_at,
    )


def interval_is_covered(
    target: CoverageInterval,
    intervals: Sequence[CoverageInterval],
) -> bool:
    return any(
        interval.source_key == target.source_key
        and interval.oldest_post_id <= target.oldest_post_id
        and interval.newest_post_id >= target.newest_post_id
        for interval in intervals
    )


def interval_reaches_older_coverage(
    target: CoverageInterval,
    intervals: Sequence[CoverageInterval],
) -> bool:
    """Return whether an older-directed scan has rejoined saved coverage."""

    return any(
        interval.source_key == target.source_key
        and interval.oldest_post_id <= target.oldest_post_id
        and interval.newest_post_id >= target.oldest_post_id - 1
        for interval in intervals
    )


def recent_coverage_sample(intervals, absences, observed_ids=None):
    """Count unresolved ID spans below the observed head, never missing posts.

    Clip to the scanned frontier on both sides. Confirmed absences can fill
    interior IDs but cannot expand either boundary. This is diagnostic only.
    """
    if not intervals:
        return None
    high = max(row.newest_post_id for row in intervals)
    low = max(high - RECENT_COVERAGE_IDS + 1, min(row.oldest_post_id for row in intervals))
    cursor = low
    gaps = remaining = observed = 0
    for row in normalize_effective_coverage(intervals, absences):
        if row.newest_post_id < low:
            continue
        if row.oldest_post_id > high:
            break
        if row.oldest_post_id > cursor:
            gaps += 1
            remaining += row.oldest_post_id - cursor
            # Gaps are disjoint and clipped to RECENT_COVERAGE_IDS. Repeated
            # sightings and observations outside the final window contribute 0.
            if observed_ids:
                observed += sum(i in observed_ids for i in range(cursor, row.oldest_post_id))
        cursor = row.newest_post_id + 1
    sample = {"id_window": high - low + 1, "open_gaps": gaps, "unchecked_ids": remaining}
    if observed_ids is not None:
        sample["seen_in_gaps"] = observed
    return sample


def select_history_target(
    intervals: Sequence[CoverageInterval],
    *,
    prefer_gap: bool = True,
    after_gap_id: Optional[int] = None,
) -> tuple[Optional[int], str]:
    """Choose the newest unresolved gap before extending the old frontier.

    The keyword arguments remain accepted for compatibility with older callers
    and persisted-state tests, but no longer change latest-first priority.
    """

    del prefer_gap, after_gap_id
    if not intervals:
        return None, "bootstrap"

    ordered = sorted(intervals, key=lambda item: item.newest_post_id, reverse=True)
    for newer, older in zip(ordered, ordered[1:]):
        if newer.oldest_post_id > older.newest_post_id + 1:
            return newer.oldest_post_id - 1, "gap"
    frontier = min(interval.oldest_post_id for interval in ordered) - 1
    if frontier <= 0:
        return None, "complete"
    return frontier, "frontier"


def count_qualifying(posts: Sequence[DcinsidePost], target: TargetBoard) -> int:
    return sum(
        1
        for post in posts
        if is_qualifying_post(
            post,
            target.min_upvotes,
            target.min_comments,
            policy=target.policy,
            subject_rules=target.subject_rules,
        )
    )


def parse_datetime(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    return ensure_aware(parsed)


def parse_optional_datetime(value: str) -> Optional[datetime]:
    if not value:
        return None
    try:
        return parse_datetime(value)
    except ValueError:
        return None


def finalization_eligibility_is_id_suffix(
    posts: Sequence[DcinsidePost], cutoff: datetime
) -> bool:
    """Require finalized rows to be a suffix in canonical descending-ID order."""

    eligible_seen = False
    for post in sorted(
        posts, key=lambda item: int(item.external_post_id), reverse=True
    ):
        eligible = parse_datetime(post.created_at) <= cutoff
        if eligible:
            eligible_seen = True
        elif eligible_seen:
            return False
    return True


def navigation_is_clamped_to_earlier_page(
    navigation: DcinsideNavigationDiagnostics,
    *,
    requested_page: int,
) -> bool:
    """Recognize DCInside's exact beyond-the-end page clamp."""

    current_page = navigation.current_page
    return (
        requested_page > 1
        and navigation.requested_page == requested_page
        and current_page is not None
        and 0 < current_page < requested_page
        and navigation.paging_container_seen
        and navigation.paging_container_count >= 1
        and (
            navigation.paging_container_closed_count
            == navigation.paging_container_count
        )
        and [error.code for error in navigation.errors]
        == ["requested_page_mismatch"]
        and navigation_page_relationships_are_valid(navigation)
    )


def board_id_from_url(board_url: str) -> str:
    values = parse_qs(
        urlparse(board_url).query,
        keep_blank_values=True,
    ).get("id", [])
    if len(values) != 1 or not values[0].strip():
        raise ValueError("Target board URL must contain exactly one non-empty id")
    return values[0].strip()


def ensure_aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def positive_int(value: object, *, default: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed > 0 else default


def env_float(name: str, default: float) -> float:
    raw = get_env(name, str(default))
    try:
        return float(raw)
    except ValueError:
        return default


def env_int(name: str, default: int) -> int:
    raw = get_env(name, str(default))
    try:
        return int(raw)
    except ValueError:
        return default


def config_from_env() -> CycleConfig:
    return CycleConfig(
        finalization_age_hours=env_float(
            "TC_FINALIZATION_AGE_HOURS", DEFAULT_FINALIZATION_AGE_HOURS
        ),
        hot_lookback_minutes=env_float(
            "TC_HOT_LOOKBACK_MINUTES", DEFAULT_HOT_LOOKBACK_MINUTES
        ),
        hot_max_seconds=env_float("TC_HOT_MAX_SECONDS", DEFAULT_HOT_MAX_SECONDS),
        cycle_max_seconds=env_float("TC_CYCLE_MAX_SECONDS", DEFAULT_CYCLE_MAX_SECONDS),
        min_request_interval_seconds=env_float(
            "TC_REQUEST_INTERVAL_SECONDS", DEFAULT_MIN_REQUEST_INTERVAL_SECONDS
        ),
        deep_reserved_seconds=env_float(
            "TC_DEEP_RESERVED_SECONDS", DEFAULT_DEEP_RESERVED_SECONDS
        ),
        block_cooldown_hours=env_float(
            "TC_BLOCK_COOLDOWN_HOURS", DEFAULT_BLOCK_COOLDOWN_HOURS
        ),
        transient_fetch_attempts=env_int(
            "TC_TRANSIENT_FETCH_ATTEMPTS", DEFAULT_TRANSIENT_FETCH_ATTEMPTS
        ),
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run one safe TodayCommunity hot-scan/finalization cycle."
    )
    parser.add_argument("--target")
    parser.add_argument(
        "--mode",
        choices=VALID_CYCLE_MODES,
        default=CYCLE_MODE_HOT,
        help="Run the full cycle, only the hot scan, or only finalization/backfill.",
    )
    parser.add_argument(
        "--persist",
        action="store_true",
        default=is_truthy(get_env("TC_PERSIST", "0")),
    )
    args = parser.parse_args()
    if args.mode != CYCLE_MODE_HOT and not args.target:
        parser.error("a one-off historical scan requires an explicit --target")
    args.target = args.target or "dcinside-singularity"
    return args


def status_requires_failure_exit(status: str) -> bool:
    return status in {"blocked", "failed"}


def main() -> None:
    args = parse_args()
    config = config_from_env()
    target = get_target(args.target)
    client = None
    if args.persist:
        client = D1Client(
            account_id=get_required_env("TC_CF_ACCOUNT_ID"),
            database_id=get_required_env("TC_CF_DATABASE_ID"),
            api_token=get_required_env("TC_CF_API_TOKEN"),
        )

    runtime = CycleRuntime(
        min_request_interval_seconds=config.min_request_interval_seconds,
        total_seconds=config.cycle_max_seconds,
        hot_seconds=config.hot_max_seconds,
    )
    result = CrawlCycle(
        target=target,
        config=config,
        runtime=runtime,
        client=client,
        mode=args.mode,
        curate_new_posts=True,
    ).run()
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if status_requires_failure_exit(str(result["status"])):
        raise SystemExit(1)


if __name__ == "__main__":
    chrome_documents.configure_cli()
    main()
