# Verify the complete backend unit stack

The user requests all stacked branches rebased onto latest origin/main, full frontend/backend E2E, happy-path and edge-case coverage, review, and PRs toward main. Existing behavior and neutral chat naming stay unchanged. Existing untracked handoffs and the independent frontend IndexedDB branch are preserved.

Use the existing real Postgres/Redis, process E2E, frontend live lab, TCP/HTTP transport and packaged browser/Electron suites. Dedicated test databases and a separate Docker project isolate failure drills. Reuse existing coverage and add missing HTTP rejection/boundary/recovery cases and removed-flag startup checks in backend/e2e; DeskFlow source stays unchanged. Compared with a new E2E framework, extending the established harness keeps all checks executable with existing commands. Mock-only checks cannot establish interoperability.

Main has removed etcd and replicas: preserve those removals in every rebased branch, adjust gate prerequisites and remove exactly their seven obsolete baseline names. Keep architecture allowances empty at the tip and all dependency rules intact. Keep the two legacy-named guard tests because their current assertions still enforce zero allowances and no legacy escape hatch.

Record branch SHAs, exact commands, pass/fail/skip counts and original failed attempts. Investigate failures before reruns. Review the whole diff independently. Publish stacked PRs: R0 targets main and each successor targets its predecessor, preserving a merge path into main. No merges or DeskFlow source edits.
