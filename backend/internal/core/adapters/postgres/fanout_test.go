package postgres

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	appfanout "github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// fanFixture is a chat of its own (fresh users, so no other test's devices are targets) with the
// given devices, and the drainer over it.
type fanFixture struct {
	fixture
	fan  *Fanout
	conv int64
}

func newFanFixture(t *testing.T, devices ...queue.Device) fanFixture {
	t.Helper()
	st := open(t)
	conv := int64(7000 + time.Now().UnixNano()%1000)
	resetConvs(t, st, conv)
	seen := map[string]bool{}
	for _, d := range devices {
		if !seen[d.User] {
			exec(t, fmt.Sprintf(`INSERT INTO conv_members (conv_id, user_id) VALUES (%d, '%s')`, conv, d.User))
			seen[d.User] = true
		}
		exec(t, fmt.Sprintf(`INSERT INTO devices (user_id, device_id) VALUES ('%s', '%s') ON CONFLICT DO NOTHING`, d.User, d.Device))
	}
	return fanFixture{fixture: st, fan: NewFanout(st.Pool, st.Pool.MemberDevices), conv: conv}
}

// send saves a message from `from` with tasks for parts.
func (f fanFixture) send(t *testing.T, from queue.Device, clientID string, id int64, parts ...int) {
	t.Helper()
	m := chat.NewMessage{ConvID: f.conv, SenderUser: from.User, SenderDevice: from.Device, ClientMsgID: clientID, Body: "b-" + clientID}
	if _, _, err := f.Save(context.Background(), m, id, parts); err != nil {
		t.Fatal(err)
	}
}

func entriesFor(out []appfanout.Appended, d queue.Device) []queue.Entry {
	for _, a := range out {
		if a.Device == d {
			return a.Entries
		}
	}
	return nil
}

// TestDrainAppendsInTaskOrder: the tasks of one partition become queue entries in task order,
// numbered 1, 2… per device, carrying the message; the tasks are gone afterwards.
func TestDrainAppendsInTaskOrder(t *testing.T) {
	alice, bob := queue.Device{User: uniq("al"), Device: "pc"}, queue.Device{User: uniq("bo"), Device: "pc"}
	f := newFanFixture(t, alice, bob)
	p := queue.PartitionOf(bob.User, bob.Device)
	f.send(t, alice, "A", 501, p)
	f.send(t, alice, "B", 502, p)

	out, locked, err := f.fan.Drain(context.Background(), p, 100)
	if err != nil || !locked {
		t.Fatalf("drain: locked=%v err=%v", locked, err)
	}
	got := entriesFor(out, bob)
	if len(got) != 2 || got[0].ActionID != 1 || got[0].ServerID != 501 || got[1].ActionID != 2 || got[1].ServerID != 502 {
		t.Fatalf("bob's entries = %+v, want action 1 → 501, 2 → 502", got)
	}
	if got[0].Kind != queue.KindMsg || got[0].Msg == nil || got[0].Msg.Body != "b-A" || got[0].Msg.ClientMsgID != "A" {
		t.Fatalf("entry 1 does not carry message A: %+v", got[0])
	}
	if n := count(t, f.fixture, `SELECT count(*) FROM fanout_tasks WHERE part = $1`, p); n != 0 {
		t.Fatalf("%d tasks left, want 0", n)
	}
	if n := count(t, f.fixture, `SELECT last_action_id FROM device_queue_head WHERE user_id = $1 AND device_id = $2`, bob.User, bob.Device); n != 2 {
		t.Fatalf("bob's last_action_id = %d, want 2", n)
	}
}

// TestDrainExcludesSendingDevice: the sender's other devices get the message, the sending one not.
func TestDrainExcludesSendingDevice(t *testing.T) {
	user := uniq("multi")
	pc, phone := queue.Device{User: user, Device: "pc"}, queue.Device{User: user, Device: "phone"}
	f := newFanFixture(t, pc, phone)
	parts := []int{queue.PartitionOf(user, "pc"), queue.PartitionOf(user, "phone")}
	slices.Sort(parts)
	parts = slices.Compact(parts)
	f.send(t, pc, "m", 601, parts...)
	for _, p := range parts {
		if _, _, err := f.fan.Drain(context.Background(), p, 100); err != nil {
			t.Fatal(err)
		}
	}
	if n := count(t, f.fixture, `SELECT count(*) FROM device_queue WHERE user_id = $1 AND device_id = 'phone'`, user); n != 1 {
		t.Fatalf("phone has %d entries, want 1", n)
	}
	if n := count(t, f.fixture, `SELECT count(*) FROM device_queue WHERE user_id = $1 AND device_id = 'pc'`, user); n != 0 {
		t.Fatalf("the sending pc has %d entries, want 0", n)
	}
}

// TestDrainNoHoleCounter: three drains of 50 tasks number one device's entries 1..150, no gap.
func TestDrainNoHoleCounter(t *testing.T) {
	alice, bob := queue.Device{User: uniq("al"), Device: "pc"}, queue.Device{User: uniq("bo"), Device: "pc"}
	f := newFanFixture(t, alice, bob)
	p := queue.PartitionOf(bob.User, bob.Device)
	for i := 1; i <= 150; i++ {
		f.send(t, alice, fmt.Sprint("n", i), int64(1000+i), p)
	}
	for range 3 {
		if _, _, err := f.fan.Drain(context.Background(), p, 50); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := f.pgx.Query(context.Background(),
		`SELECT action_id, server_id FROM device_queue WHERE user_id = $1 AND device_id = $2 ORDER BY action_id`, bob.User, bob.Device)
	must(t, err)
	got, err := pgx.CollectRows(rows, pgx.RowToStructByPos[struct{ A, S int64 }])
	must(t, err)
	if len(got) != 150 {
		t.Fatalf("%d entries, want 150", len(got))
	}
	for i, r := range got {
		if r.A != int64(i+1) || r.S != int64(1001+i) {
			t.Fatalf("entry %d = action %d server %d, want %d → %d (task order, no hole)", i, r.A, r.S, i+1, 1001+i)
		}
	}
}

// TestDrainSkipLocked: while another core holds a partition, Drain returns at once, locked=false.
func TestDrainSkipLocked(t *testing.T) {
	f := newFanFixture(t, queue.Device{User: uniq("x"), Device: "pc"})
	ctx := context.Background()
	holder, err := f.pgx.Begin(ctx)
	must(t, err)
	defer holder.Rollback(ctx)
	if _, err := holder.Exec(ctx, `SELECT part FROM fanout_partition WHERE part = 3 FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	_, locked, err := f.fan.Drain(ctx, 3, 100)
	if err != nil || locked {
		t.Fatalf("drain of a held partition: locked=%v err=%v, want false, nil", locked, err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("drain waited %v for the held partition, want no wait", d)
	}
}

// TestDrainAfterHolderDies: a core dies holding a partition mid-drain. Its connection goes, the
// row lock and the half-done tx with it, and the next core appends every task exactly once.
func TestDrainAfterHolderDies(t *testing.T) {
	alice, bob := queue.Device{User: uniq("al"), Device: "pc"}, queue.Device{User: uniq("bo"), Device: "pc"}
	f := newFanFixture(t, alice, bob)
	p := queue.PartitionOf(bob.User, bob.Device)
	for i := 1; i <= 3; i++ {
		f.send(t, alice, fmt.Sprint("d", i), int64(700+i), p)
	}
	ctx := context.Background()
	dying, err := pgx.Connect(ctx, testenv.URL(t))
	must(t, err)
	tx, err := dying.Begin(ctx)
	must(t, err)
	var pid int
	must(t, tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&pid))
	if _, err := tx.Exec(ctx, `SELECT part FROM fanout_partition WHERE part = $1 FOR UPDATE`, p); err != nil {
		t.Fatal(err)
	}
	// Half of a drain: the head moved and one entry was written, then the core died.
	if _, err := tx.Exec(ctx, `INSERT INTO device_queue_head (user_id, device_id, last_action_id) VALUES ($1, $2, 1)
		ON CONFLICT (user_id, device_id) DO UPDATE SET last_action_id = 1`, bob.User, bob.Device); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO device_queue (user_id, device_id, action_id, kind, conv_id, server_id) VALUES ($1, $2, 1, 'msg', $3, 701)`,
		bob.User, bob.Device, f.conv); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pgx.Exec(ctx, `SELECT pg_terminate_backend($1)`, pid); err != nil {
		t.Fatal(err)
	}
	var out []appfanout.Appended
	testenv.Eventually(t, 5*time.Second, "another core to take the partition", func() bool {
		o, locked, err := f.fan.Drain(ctx, p, 100)
		out = append(out, o...)
		return err == nil && locked
	})
	got := entriesFor(out, bob)
	if len(got) != 3 || got[0].ActionID != 1 || got[0].ServerID != 701 || got[2].ActionID != 3 || got[2].ServerID != 703 {
		t.Fatalf("entries after the takeover = %+v, want 1..3 → 701..703 exactly once", got)
	}
}
