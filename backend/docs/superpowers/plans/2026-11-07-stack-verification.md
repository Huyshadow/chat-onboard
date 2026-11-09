# Full Stack Verification Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify, review and publish the complete rebased backend unit stack.
**Architecture:** Existing harnesses test each branch and the integrated tip with isolated real services. Add focused process E2E tests for uncovered boundaries.
**Tech Stack:** Go 1.26.10, Postgres 17, Redis 7, Node 24, pnpm 10.33.0, Vitest and Playwright/Electron.
**Spec:** docs/superpowers/specs/2026-11-07-stack-verification-design.md

## Global Constraints
- Preserve main’s etcd/replica removal and all architecture constraints.
- No skipped tests to obtain a green result; inspect original failures before retrying.
- Keep DeskFlow source and existing unrelated work unchanged.

## Review Focus
- Invalid, empty, NUL and oversized payloads cannot consume sequence numbers.
- Non-members cannot read, write or move conversation cursors.
- Maximum-size UTF-8 text preserves bytes and retry deduplication.
- Rejected requests cannot stop a later valid send/delivery.
- Removed infrastructure flags remain rejected after rebasing.

### Task 1: Rebase and audit branches
- [x] Fetch origin/main, back up refs and rebase with --update-refs.
- [ ] Compile every branch independently, fix conflicts at the earliest owning branch, and rerun task gates.

### Task 2: Process E2E coverage
**Files:** Create e2e/boundaries_test.go; modify e2e/direct_test.go.
- [ ] Add table cases asserting HTTP status, failed-SEND ref, empty durable log and unchanged recipient history for invalid/member-denied requests.
- [ ] Send exactly 4000 UTF-8 bytes, verify ACK seq 1, exact stored body, one recipient delivery and same ACK on duplicate request.
- [ ] Extend startup guards to reject --lease, --etcd and --pg-replica.
- [ ] Run new cases against real processes, then the complete E2E suite including the frontend live lab.

### Task 3: Integrated verification
- [ ] Run ca-gate --full R11, qa gate, load-baseline count comparison and diff --check.
- [ ] Run frontend lint, typecheck, all unit tests, transport, stress, web build and full packaged Electron/browser E2E including real-backend ping/pong.

### Task 4: Review and publish
- [ ] Resolve important independent review findings; record exact evidence and remaining limits.
- [ ] Commit scoped changes and handoff; re-fetch main and verify ancestry; push the R11 tip and create one cumulative PR to main with accurate verification status.
