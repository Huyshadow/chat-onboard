package main

import (
	"bytes"
	"context"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appaudit "github.com/huydang/backend/internal/core/application/audit"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestAuditCommand (ZL-M7 A8): `chat audit verify` prints the head an operator copies out of
// the database, and `tail` shows who did what without any content.
func TestAuditCommand(t *testing.T) {
	ctx := context.Background()
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	st.Audit(ctx, appaudit.Event{ActorUser: "bob", ActorDevice: "laptop", Action: "media.read", Object: "media/x", Outcome: "deny"})
	var out bytes.Buffer
	if err := audit(ctx, appaudit.NewService(st), []string{"verify"}, &out); err != nil || !strings.HasPrefix(out.String(), "ok: 1 rows, head ") {
		t.Fatalf("verify = %q, %v", out.String(), err)
	}
	out.Reset()
	if err := audit(ctx, appaudit.NewService(st), []string{"tail", "5"}, &out); err != nil || !strings.Contains(out.String(), "deny   bob/laptop  media.read") {
		t.Fatalf("tail = %q, %v", out.String(), err)
	}
}

// TestRunAudit: the operator entry point refuses an empty command line, opens the database on
// its own, and prints the same verify/tail output as the tested helper; an unknown subcommand
// or a non-positive tail count is an error, not a silent no-op.
func TestRunAudit(t *testing.T) {
	ctx := context.Background()
	if err := runAudit(ctx, nil); err == nil || !strings.Contains(err.Error(), "usage: chat audit") {
		t.Fatalf("no args: err = %v, want the usage error", err)
	}
	pg := testenv.PGURL(t)
	t.Setenv("CHAT_PG", pg)
	st, err := postgres.Open(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	st.Audit(ctx, appaudit.Event{ActorUser: "carol", ActorDevice: "web", Action: "msg.recall", Object: "conv/1/#3", Outcome: "ok"})
	out := captureStdout(t)
	if err := runAudit(ctx, []string{"verify"}); err != nil || !strings.HasPrefix(out.String(), "ok: 1 rows, head ") {
		t.Fatalf("verify = %q, %v", out.String(), err)
	}
	if err := runAudit(ctx, []string{"tail"}); err != nil || !strings.Contains(out.String(), "carol/web") {
		t.Fatalf("tail = %q, %v", out.String(), err)
	}
	if err := runAudit(ctx, []string{"bogus"}); err == nil || !strings.Contains(err.Error(), `unknown audit command "bogus"`) {
		t.Fatalf("bogus: err = %v", err)
	}
	for _, n := range []string{"0", "-1", "x"} {
		if err := runAudit(ctx, []string{"tail", n}); err == nil || !strings.Contains(err.Error(), "bad count") {
			t.Errorf("tail %s: err = %v, want bad count", n, err)
		}
	}
}

// TestRunAuditUnreachable: with Postgres down the command fails with the connection error, so
// a cron job running `audit verify` pages instead of reporting a false "ok".
func TestRunAuditUnreachable(t *testing.T) {
	t.Setenv("CHAT_PG", "postgres://chat:chat@127.0.0.1:1/chat?connect_timeout=1")
	if err := runAudit(context.Background(), []string{"verify"}); err == nil {
		t.Fatal("verify succeeded without a database")
	}
}

// TestAuditVerifyReportsBrokenChain: a row edited behind the log's back makes `verify` print
// BROKEN with the row id and return an error (exit 1): the tamper evidence the log exists for.
func TestAuditVerifyReportsBrokenChain(t *testing.T) {
	ctx := context.Background()
	pg := testenv.PGURL(t)
	st, err := postgres.Open(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	st.Audit(ctx, appaudit.Event{ActorUser: "bob", ActorDevice: "laptop", Action: "media.read", Object: "media/x", Outcome: "ok"})
	st.Audit(ctx, appaudit.Event{ActorUser: "bob", ActorDevice: "laptop", Action: "media.read", Object: "media/y", Outcome: "ok"})
	conn, err := pgx.Connect(ctx, pg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `ALTER TABLE audit_log DISABLE TRIGGER USER`); err != nil {
		t.Skipf("can't disable the append-only trigger to simulate tampering: %v", err)
	}
	defer conn.Exec(ctx, `ALTER TABLE audit_log ENABLE TRIGGER USER`)
	if _, err := conn.Exec(ctx, `UPDATE audit_log SET object = 'media/forged' WHERE id = (SELECT min(id) FROM audit_log)`); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	err = audit(ctx, appaudit.NewService(st), []string{"verify"}, &out)
	if err == nil || !strings.HasPrefix(out.String(), "BROKEN at row ") {
		t.Fatalf("verify = %q, %v; want BROKEN and an error", out.String(), err)
	}
}
