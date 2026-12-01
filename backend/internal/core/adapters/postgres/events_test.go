package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/migrations"
	"github.com/jackc/pgx/v5/pgconn"
)

// createdEvents returns the message_created event_seq values of conv, ordered by message seq.
func createdEvents(t *testing.T, st fixture, conv int64) []int64 {
	t.Helper()
	rows, err := st.pgx.Query(context.Background(),
		`SELECT event_seq FROM observation_events
		 WHERE conv_id = $1 AND kind = 'message_created' ORDER BY message_seq`, conv)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var n int64
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		out = append(out, n)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestAppendWritesCreatedEvent: every committed message has exactly one message_created event,
// numbered by the conversation's counter, with the sender as actor and the client's id as its
// dedupe key. Append reports that number so fan-out can key the outbox row by it.
func TestAppendWritesCreatedEvent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	out, dup, err := st.Append(ctx, msg(1, 1, "c-1"))
	if err != nil || dup {
		t.Fatalf("append: dup=%v err=%v", dup, err)
	}
	var seq, msgSeq int64
	var actorUser, actorDevice, clientID string
	var n int
	if err := st.pgx.QueryRow(ctx,
		`SELECT count(*) OVER (), event_seq, message_seq, actor_user, actor_device, client_event_id
		 FROM observation_events WHERE conv_id = 1 AND kind = 'message_created'`).
		Scan(&n, &seq, &msgSeq, &actorUser, &actorDevice, &clientID); err != nil {
		t.Fatalf("read the event back: %v", err)
	}
	if n != 1 || seq != out.EventSeq || out.EventSeq != 1 || msgSeq != 1 ||
		actorUser != "alice" || actorDevice != "phone" || clientID != "c-1" {
		t.Fatalf("event = n %d seq %d msg %d actor %s/%s id %q; Append returned EventSeq %d; want one event, seq 1 = EventSeq, alice/phone, c-1",
			n, seq, msgSeq, actorUser, actorDevice, clientID, out.EventSeq)
	}
	var next int64
	if err := st.pgx.QueryRow(ctx, `SELECT next_event_seq FROM conv_event_counter WHERE conv_id = 1`).Scan(&next); err != nil || next != 2 {
		t.Fatalf("counter = %d (err %v), want 2", next, err)
	}
	second, _, err := st.Append(ctx, msg(2, 1, "c-2"))
	if err != nil || second.EventSeq != 2 {
		t.Fatalf("second append: EventSeq %d err %v, want 2", second.EventSeq, err)
	}
}

// TestDuplicateAppendReturnsEventSeq: a retry after a lost ACK gets the original event number
// back (read from the event row) and does not create a second event.
func TestDuplicateAppendReturnsEventSeq(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, _, err := st.Append(ctx, msg(1, 1, "c-1"))
	if err != nil {
		t.Fatal(err)
	}
	again, dup, err := st.Append(ctx, msg(2, 1, "c-1"))
	if err != nil || !dup {
		t.Fatalf("retry: dup=%v err=%v, want dup", dup, err)
	}
	if first.EventSeq == 0 || again.EventSeq != first.EventSeq {
		t.Fatalf("retry EventSeq = %d, want the original %d", again.EventSeq, first.EventSeq)
	}
	if got := createdEvents(t, st, 1); len(got) != 1 || got[0] != first.EventSeq {
		t.Fatalf("events = %v, want exactly [%d]", got, first.EventSeq)
	}
}

// TestEventSeqNoGapOnRollback: an event number is taken inside the write transaction, so a send
// that fails afterwards gives it back. Two failures are tried: a stale epoch (refused before the
// number is taken) and an outbox insert that fails AFTER the event was written. In both, the
// next send gets previous+1.
func TestEventSeqNoGapOnRollback(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	first, _, err := st.Append(ctx, msg(1, 2, "c-1"))
	if err != nil || first.EventSeq != 1 {
		t.Fatalf("first: EventSeq %d err %v", first.EventSeq, err)
	}

	if _, _, err := st.Append(ctx, msg(2, 1, "stale")); !errors.Is(err, conversation.ErrFenced) {
		t.Fatalf("stale epoch: err = %v, want conversation.ErrFenced", err)
	}

	// A leftover outbox row for event_seq 2 (the next event) makes the outbox insert collide,
	// after the message and its event were already written in the same transaction.
	if _, err := st.pgx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, event_seq) VALUES (1, 2, 2)`); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.Append(ctx, msg(2, 2, "late-failure")); err == nil {
		t.Fatal("append with a colliding outbox row succeeded, want an error")
	}
	var events int
	if err := st.pgx.QueryRow(ctx, `SELECT count(*) FROM observation_events WHERE conv_id = 1`).Scan(&events); err != nil || events != 1 {
		t.Fatalf("events after rollback = %d (err %v), want 1: the failed send left an event behind", events, err)
	}

	// Clear the planted row: the next send gets event_seq 2 again, and the outbox key is
	// (conv_id, event_seq), so the leftover would collide with it.
	if _, err := st.pgx.Exec(ctx, `DELETE FROM outbox WHERE conv_id = 1 AND event_seq = 2`); err != nil {
		t.Fatal(err)
	}
	next, _, err := st.Append(ctx, msg(3, 2, "c-3"))
	if err != nil || next.EventSeq != first.EventSeq+1 {
		t.Fatalf("next EventSeq = %d (err %v), want %d: a rollback left a gap", next.EventSeq, err, first.EventSeq+1)
	}
}

// TestEventChecks: the table's CHECKs refuse a reaction event with the wrong shape. Each case
// is otherwise valid (real message, real react, real device), so only the CHECK can be what fails.
func TestEventChecks(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "c-1")); err != nil { // event_seq 1
		t.Fatal(err)
	}
	const ins = `INSERT INTO observation_events
		(conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id,
		 react_key, react_id, reaction_revision, is_noop, count, delta)
		VALUES (1, $1, $2, 1, 'alice', 'phone', $3, $4, $5, $6, false, 1, 1)`
	// positive control: a well-formed reaction_added is accepted, so the refusals below are the CHECKs.
	if _, err := st.pgx.Exec(ctx, ins, 2, "reaction_added", "ok", "like", likeID, 1); err != nil {
		t.Fatalf("well-formed reaction_added refused: %v", err)
	}
	for _, c := range []struct {
		name  string
		kind  string
		key   any
		id    any
		revis int
	}{
		{"reaction_added without react_id", "reaction_added", "like", nil, 1},
		{"reactions_cleared with react_key", "reactions_cleared", "like", nil, 1},
		{"reaction_removed is no longer a kind (MR-1)", "reaction_removed", "like", likeID, 1},
	} {
		_, err := st.pgx.Exec(ctx, ins, 3, c.kind, "x-"+c.name, c.key, c.id, c.revis)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
			t.Errorf("%s: err = %v, want check_violation (23514)", c.name, err)
		}
	}
}

// TestReactionDedupeSharedNamespace: add and clear (MR-1) share one dedupe index, so a retried
// client_op_id can't become a second event even if the retry is a different kind.
func TestReactionDedupeSharedNamespace(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	if _, _, err := st.Append(ctx, msg(1, 1, "c-1")); err != nil {
		t.Fatal(err)
	}
	const ins = `INSERT INTO observation_events
		(conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id,
		 react_key, react_id, reaction_revision, count, delta)
		VALUES (1, $1, $2, 1, 'alice', 'phone', 'x', 'like', $3, $4, 1, 1)`
	if _, err := st.pgx.Exec(ctx, ins, 2, "reaction_added", likeID, 1); err != nil {
		t.Fatalf("reaction_added: %v", err)
	}
	_, err := st.pgx.Exec(ctx, `INSERT INTO observation_events
		(conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id, reaction_revision)
		VALUES (1, 3, 'reactions_cleared', 1, 'alice', 'phone', 'x', 2)`)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23505" || pgErr.ConstraintName != "observation_events_dedupe" {
		t.Fatalf("clear with the same op id: err = %v, want unique violation observation_events_dedupe", err)
	}
}

// TestUpgradeBackfillsEvents: a database from before ZL-M9 has messages and no events. The
// migration gives every message (the recall row included) a message_created event, numbered
// 1..n in seq order, and leaves the counter at n+1. The second run adds nothing.
func TestUpgradeBackfillsEvents(t *testing.T) {
	conn := applyIn(t, schemaFor(t), preM9)
	mustExec(t, conn, `INSERT INTO messages (conv_id, seq, server_msg_id, sender_user, sender_device,
		client_msg_id, body, epoch, kind, ref_seq, recalled_at) VALUES
		(5, 1, gen_random_uuid(), 'zed', 'tablet', 'z-1', '', 0, 'msg', NULL, now()),
		(5, 2, gen_random_uuid(), 'zed', 'tablet', 'z-2', 'hi', 0, 'msg', NULL, NULL),
		(5, 3, gen_random_uuid(), 'zed', 'tablet', 'z-3', '', 0, 'recall', 1, NULL)`)

	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	rows, err := conn.Query(context.Background(),
		`SELECT event_seq, message_seq, kind, actor_user, actor_device, client_event_id
		 FROM observation_events WHERE conv_id = 5 ORDER BY message_seq`)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var ev, ms int64
		var kind, user, dev, cid string
		if err := rows.Scan(&ev, &ms, &kind, &user, &dev, &cid); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%d/%d/%s/%s/%s/%s", ev, ms, kind, user, dev, cid))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := "1/1/message_created/zed/tablet/z-1 2/2/message_created/zed/tablet/z-2 3/3/message_created/zed/tablet/z-3"
	if strings.Join(got, " ") != want {
		t.Fatalf("events = %v, want %s", got, want)
	}
	var next int64
	if err := conn.QueryRow(context.Background(), `SELECT next_event_seq FROM conv_event_counter WHERE conv_id = 5`).Scan(&next); err != nil || next != 4 {
		t.Fatalf("counter = %d (err %v), want 4", next, err)
	}
}

// TestBackfillAfterExistingEvents: a conversation that already has events (here a reaction event
// with a higher number than any message's) and then receives an event-less message, as an old
// binary would write, gets the new message's event AFTER the existing ones on the next migrate,
// and the counter moves past it. A backfill numbered from 1 would collide with the primary key.
func TestBackfillAfterExistingEvents(t *testing.T) {
	conn := applyIn(t, schemaFor(t), migrations.SQL)
	mustExec(t, conn, `INSERT INTO devices (user_id, device_id) VALUES ('alice', 'phone') ON CONFLICT DO NOTHING`)
	rawMessage := func(seq int64, clientID string) {
		mustExec(t, conn, `INSERT INTO messages (conv_id, server_id, server_msg_id, sender_user, sender_device,
			client_msg_id, body, epoch) VALUES (1, $1, gen_random_uuid(), 'alice', 'phone', $2, 'hi', 0)`, seq, clientID)
	}
	rawMessage(1, "b-1")
	mustExec(t, conn, migrations.SQL) // message 1 gets event 1
	mustExec(t, conn, `INSERT INTO observation_events
		(conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id,
		 react_key, react_id, reaction_revision, count, delta)
		VALUES (1, 5, 'reaction_added', 1, 'alice', 'phone', 'op-1', 'like', $1, 1, 1, 1)`, likeID)

	rawMessage(2, "b-2") // no event: written by a binary that predates events
	mustExec(t, conn, migrations.SQL)
	mustExec(t, conn, migrations.SQL)

	var ev1, ev2, next int64
	ctx := context.Background()
	if err := conn.QueryRow(ctx, `SELECT event_seq FROM observation_events
		WHERE conv_id = 1 AND kind = 'message_created' AND message_seq = 1`).Scan(&ev1); err != nil || ev1 != 1 {
		t.Fatalf("message 1 event = %d (err %v), want 1 (unchanged)", ev1, err)
	}
	if err := conn.QueryRow(ctx, `SELECT event_seq FROM observation_events
		WHERE conv_id = 1 AND kind = 'message_created' AND message_seq = 2`).Scan(&ev2); err != nil || ev2 != 6 {
		t.Fatalf("message 2 event = %d (err %v), want 6 = current max (5) + 1", ev2, err)
	}
	if err := conn.QueryRow(ctx, `SELECT next_event_seq FROM conv_event_counter WHERE conv_id = 1`).Scan(&next); err != nil || next != 7 {
		t.Fatalf("counter = %d (err %v), want 7", next, err)
	}
}
