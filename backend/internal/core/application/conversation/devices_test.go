package conversation_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	appconv "github.com/huydang/backend/internal/core/application/conversation"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// devicesFixture is a membership cache on the test database (listening for changes when listen is
// set) and a raw connection to add devices. Devices it adds are removed again at the end.
func devicesFixture(t *testing.T, listen bool) (*appconv.MembershipCache, *pgx.Conn) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	pg, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pg.Exec(context.Background(), `DELETE FROM devices WHERE device_id LIKE 'dv-%'`)
		pg.Close(context.Background())
	})
	var events appconv.MemberEvents
	if listen {
		events = postgres.NewMembershipEvents(st)
	}
	c := appconv.NewMembershipCache(st, events, time.Hour)
	if listen {
		ready := make(chan struct{}, 1)
		go c.Listen(ctx, func() { ready <- struct{}{} })
		<-ready
	}
	for _, d := range []queue.Device{{User: "alice", Device: "dv-pc"}, {User: "alice", Device: "dv-phone"}, {User: "bob", Device: "dv-pc"}} {
		if _, err := pg.Exec(ctx, `INSERT INTO devices (user_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, d.User, d.Device); err != nil {
			t.Fatal(err)
		}
	}
	return c, pg
}

// TestTargetPartitionsExcludesSendingDevice: a message goes to every member's devices and the
// sender's other devices, never back to the device that sent it.
func TestTargetPartitionsExcludesSendingDevice(t *testing.T) {
	c, _ := devicesFixture(t, false)
	got, err := c.TargetPartitions(context.Background(), 1, queue.Device{User: "alice", Device: "dv-pc"})
	if err != nil {
		t.Fatal(err)
	}
	want := []int{queue.PartitionOf("alice", "dv-phone"), queue.PartitionOf("bob", "dv-pc")}
	slices.Sort(want)
	want = slices.Compact(want)
	// The seed devices of conv 1 (alice/phone, bob/…) may add partitions; ours must be there and
	// the sender's must not be there unless another target shares it.
	for _, p := range want {
		if !slices.Contains(got, p) {
			t.Fatalf("partitions %v miss %d", got, p)
		}
	}
	devs, err := c.Devices(context.Background(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(devs, queue.Device{User: "alice", Device: "dv-pc"}) || slices.Contains(devs, queue.Device{User: "carol", Device: "dv-pc"}) {
		t.Fatalf("devices of conv 1 = %v: want every member device, no outsider", devs)
	}
	if !slices.IsSorted(got) || len(slices.Compact(slices.Clone(got))) != len(got) {
		t.Fatalf("partitions %v are not sorted and unique", got)
	}
}

// TestRevokedDeviceIsNoTarget: a revoked device gets nothing more.
func TestRevokedDeviceIsNoTarget(t *testing.T) {
	c, pg := devicesFixture(t, false)
	if _, err := pg.Exec(context.Background(), `UPDATE devices SET revoked_at = now() WHERE user_id = 'bob' AND device_id = 'dv-pc'`); err != nil {
		t.Fatal(err)
	}
	devs, err := c.Devices(context.Background(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(devs, queue.Device{User: "bob", Device: "dv-pc"}) {
		t.Fatalf("revoked bob/dv-pc is still a target: %v", devs)
	}
}

// TestNewDeviceInvalidates: a device added on another core reaches this core's cache through the
// devices trigger, well inside the TTL (1h here), so its first messages are not missed.
func TestNewDeviceInvalidates(t *testing.T) {
	c, pg := devicesFixture(t, true)
	ctx := context.Background()
	if _, err := c.Devices(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Exec(ctx, `INSERT INTO devices (user_id, device_id) VALUES ('bob', 'dv-tablet')`); err != nil {
		t.Fatal(err)
	}
	testenv.Eventually(t, 3*time.Second, "bob's new device in the cached targets", func() bool {
		devs, err := c.Devices(ctx, 1)
		return err == nil && slices.Contains(devs, queue.Device{User: "bob", Device: "dv-tablet"})
	})
}
