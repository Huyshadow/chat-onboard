# Security review at backend boundaries

Apply the relevant checks to the actual change. Preserve the documented loopback learning defaults;
production hardening is a separate scope, not permission to redesign the demo.

| Boundary | Repo evidence to inspect | Negative scenario |
| --- | --- | --- |
| Device token → HELLO | `internal/platform/auth`, `internal/cs/adapters/tcp/auth_test.go` | Valid signature for a different user/device; expired or wrong-claim token |
| CS/core identity | auth signing and `core/adapters/http/chat` authorization | Unsigned, stale or altered request when auth is enabled; forwarding must re-sign |
| Member → message/key/media | `core/application/chat`, `core/application/identity`, `core/application/media` membership checks | Valid identity outside the conversation; guessed media ID; access after membership removal |
| Upload → storage/serve | `internal/core/adapters/http/media`, `internal/core/application/media`, uploader tests | Untrusted type/name, oversized body, invalid hash/range, incomplete or rejected media |
| E2EE client → opaque server | `internal/client/adapters/e2ee`, `client/adapters/cryptosession`, CS compatibility | Plaintext canary leaks into durable/server state; old client loses sequence position |
| Diagnostics/audit | `cmd/chat/ops.go`, `core/adapters/postgres/audit.go` | Tokens/content in errors or logs; audit mutation; management endpoint exposed beyond intended lab scope |

Recheck authorization for each operation rather than equating a verified token with membership. Use
parameterized SQL and existing path/content validation. Bound request sizes, timeouts, retries and
concurrency at the relevant edge. Keep private keys, tokens, plaintext content and connection secrets
out of output. Cite a concrete path and failing scenario for each finding; documented opt-in auth
and the EICAR-only scanner are limits, not newly discovered defects.

Primary references: [OWASP authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html),
[REST security](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html),
[file upload](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html).
