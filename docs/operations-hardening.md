# Operational hardening — incident-driven guide (2026-08)

This document maps the incidents observed while running Dark Kitchen on the
`tiktok-analytics-factory` project to the mechanisms that now prevent or
contain them. It is the operator-facing entry point; `docs/architecture.md`
carries the design rationale.

## Quick reference: tool → incident

| Incident                                            | Mechanism / tool                                                                                                                                                                                                  |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1 Destructive init over an existing configuration  | `dk setup`: refuses non-interactive overwrite, atomic timestamped backup of `config.yaml` + `.env`; `DK_SETUP_OVERWRITE=1` is the explicit confirmation                                                           |
| #3/#21 Secrets not propagated / env only at restart | MCP `dk_reload_runtime_env` re-reads `.dark-kitchen/.env` into the running daemon (names-only report, existing variables win)                                                                                     |
| #4/#30 Orphan sessions stuck `running`              | Session lease: `stalenessTimeoutMs` (default 30 min) + periodic reconciliation fails them with a durable `stuck-agent` intervention; `dk_list_agents` exposes `isStale`                                           |
| #5/#13 Ghost scheduler bookkeeping                  | Every tick reconciles `activeRuns` against the store (`reconcileWithStore`); manual cleanup via `dk_reconcile_scheduler`                                                                                          |
| #6 `dk_stop_task` side effects                      | Split semantics: `blockOnTracker=false`, and `dk_forget_task_bookkeeping` clears scheduler state without pausing or touching the tracker                                                                          |
| #7 Interrupt does not restart                       | Atomic `dk_redirect_agent` (interrupt when reachable, otherwise stop + restart) with explicit final mode/session in the response                                                                                  |
| #8 Duplicate implementers after resume              | Role-session dedup: a replacement for `(taskId, roleId, workspaceId)` reuses the live sibling instead of creating a second agent on the same branch                                                               |
| #9/#31 Ambiguous async MCP responses                | Durable operation envelope: every send/interrupt/redirect/restart/retry returns an `operationId` immediately (bounded by `waitMs`); poll `dk_get_operation`. Caller-supplied `requestId` makes retries idempotent |
| #10 Instructions processed after apparent end       | Transcript entries carry `kind`: `output`, `turn-completed`, `error`, `session-finalized`                                                                                                                         |
| #11 Empty transcripts                               | `dk_get_session_transcript` reports `available:false` with an explicit reason instead of a bare empty list; unevidenced runs must not be trusted                                                                  |
| #12/#29 Finished without evidence                   | `completed_without_evidence` gate: success with no commits, no evidence refs and no summary pauses the task with a dedicated intervention and skips PR lifecycle                                                  |
| #14 systemd restart loop                            | `deploy/systemd/dark-kitchen-project.service.example`: `StartLimitIntervalSec/Burst`, resource ceilings, guaranteed child cleanup                                                                                 |
| #16 Strict SSE transport                            | The HTTP server answers bad `Accept` headers with 406 + actionable hint before the SDK rejects                                                                                                                    |
| #17 Non-fast-forward push                           | Push integration: on rejection, fetch + ordinary merge of the remote, single retry; conflicts abort loudly. Force-push remains impossible through this path                                                       |
| #18 Synthetic data passing as real                  | Provenance gate: a verification that passes without the artifacts required in the task body is downgraded to `blocked` ("Provenance unproven")                                                                    |
| #19 Label/status drift                              | `dk_normalize_task_labels` rewrites the canonical `dk:*` state label from actual tracker state; auxiliary labels like `dk:exploratory` no longer shadow status resolution                                         |
| #20/#32 Structural deps vs semantic gates           | `dk_explain_task_readiness` computes typed readiness (`ready` / `exploratory-only` / `blocked`) from status + blockers + the explicit `dk:exploratory` label — never from the mutable label alone                 |
| #22 Resource drift                                  | `dk_get_process_metrics` (RSS/heap/CPU/uptime/slots); combine with systemd `MemoryMax`/`CPUQuota` from the unit template                                                                                          |
| #25/#26 Transient provider failures become fatal    | Bounded ACP turn retries (`promptRetries`, default 2, exponential backoff) for rate-limit/network classes — only when the turn produced no output yet. Quota errors stay failover-owned                           |
| #27 PR review by author / resume after comment      | Partially addressed at process level (top-level correction comments + `dk_redirect_agent`); full DK_REVIEW_REQUESTED requeue remains roadmap                                                                      |
| #28 Merged PR ≠ validated business gate             | Lifecycle states already separate merge vs verification; treat "merged" as infrastructure-complete only — pilot gates stay authoritative                                                                          |
| #33 Missing verification profile                    | Terminal `configuration_error` (`VerificationUnconfiguredError`), non-retryable, readable diagnostic — never an agent failure                                                                                     |

## Playbook updates for operators

1. **Timeouts are not failures anymore.** When `dk_send_instruction`,
   `dk_restart_agent` or friends time out client-side, read back
   `dk_get_operation {operationId}` from the error/accepted payload. Only
   retry with the same `requestId`.
2. **Cleaning ghost runs:** prefer `dk_forget_task_bookkeeping` over
   `dk_stop_task`; reserve blocking for deliberate human decisions.
3. **Adding secrets:** write them to `.dark-kitchen/.env`, call
   `dk_reload_runtime_env`, then start new agent sessions. Existing processes
   keep their environment.
4. **Stale agents** are failed automatically after ~30 min of silence and
   surface as `stuck-agent` interventions — resolve with retry/redirect.
5. **Never force-push.** The executor integrates remote branches
   automatically; conflicts pause the task for human resolution.

## Remaining roadmap (explicitly deferred)

- Typed conditional dependencies (`live-signal-positive` gates) in the
  scheduler graph (#20 full solution).
- Bot-account formal GitHub reviews and `DK_REVIEW_REQUESTED` requeue (#27).
- Per-run CPU/memory accounting inside the daemon (#22 fine-grained part).
- Healthcheck layering daemon/Tailscale/SSH into one probe (#15).
