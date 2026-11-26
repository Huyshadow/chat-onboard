package conversation_test

import (
	"context"
	"encoding/json"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	appconv "github.com/huydang/backend/internal/core/application/conversation"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// fixture is a cache on the test database plus a raw connection to change membership.
func fixture(t *testing.T, ttl time.Duration, listen bool) (*appconv.MembershipCache, *postgres.Pool, *pgx.Conn) {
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
		pg.Exec(context.Background(), `DELETE FROM conv_members WHERE user_id = 'dave'`)
		pg.Close(context.Background())
	})
	c := corewire.Members(st, ttl)
	if listen {
		ready := make(chan struct{})
		go c.Listen(ctx, func() { close(ready) })
		<-ready
	}
	return c, st, pg
}

// TestAddedMemberAuthorised (ZL-M6 WP8): dave is cached as "not a member" of conv 1. Once he is
// added, the trigger's NOTIFY must make the very next check see him, long before the TTL.
func TestAddedMemberAuthorised(t *testing.T) {
	ctx := context.Background()
	c, _, pg := fixture(t, time.Hour, true)
	if ok, err := c.IsMember(ctx, 1, "dave"); err != nil || ok {
		t.Fatalf("dave before: %v %v, want not a member", ok, err)
	}
	if _, err := pg.Exec(ctx, `INSERT INTO conv_members VALUES (1, 'dave')`); err != nil {
		t.Fatal(err)
	}
	testenv.Eventually(t, 2*time.Second, "dave authorised through the notification", func() bool {
		ok, err := c.IsMember(ctx, 1, "dave")
		return err == nil && ok
	})
}

// TestStaleWithinTTLWithoutListener (ZL-M6 WP8): NOTIFY is lossy, so the TTL is the backstop.
// With no listener the cache keeps its stale answer, but only until the TTL runs out. This is
// the stale window the README's known limits describe.
func TestStaleWithinTTLWithoutListener(t *testing.T) {
	ctx := context.Background()
	c, _, pg := fixture(t, 400*time.Millisecond, false)
	c.IsMember(ctx, 1, "dave")
	if _, err := pg.Exec(ctx, `INSERT INTO conv_members VALUES (1, 'dave')`); err != nil {
		t.Fatal(err)
	}
	if ok, _ := c.IsMember(ctx, 1, "dave"); ok {
		t.Fatal("no listener and no TTL expiry, yet the cache already knew: it is not caching")
	}
	time.Sleep(450 * time.Millisecond)
	if ok, _ := c.IsMember(ctx, 1, "dave"); !ok {
		t.Fatal("still stale after the TTL")
	}
}

// TestRemovedMemberStopsReceiving (ZL-M6 WP8): a member removed from a conversation must stop
// getting its messages. With fan-out reading members through the cache, the trigger's
// invalidation is what makes that happen at once.
func TestRemovedMemberStopsReceiving(t *testing.T) {
	ctx := context.Background()
	c, _, pg := fixture(t, time.Hour, true)
	if _, err := pg.Exec(ctx, `INSERT INTO conv_members VALUES (1, 'dave')`); err != nil {
		t.Fatal(err)
	}
	rdb := testenv.Redis(t)
	reg := csredis.NewPresence(rdb)
	reg.Register(ctx, "dave", "pc", "cs-m")
	sub := rdb.Subscribe(ctx, proto.ChannelIn(rdb.Options().DB, "cs-m"))
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	defer sub.Close()
	testenv.Eventually(t, 2*time.Second, "dave in the cached list", func() bool {
		ok, _ := c.IsMember(ctx, 1, "dave")
		return ok
	})
	if _, err := pg.Exec(ctx, `DELETE FROM conv_members WHERE conv_id = 1 AND user_id = 'dave'`); err != nil {
		t.Fatal(err)
	}
	testenv.Eventually(t, 2*time.Second, "dave gone from the cached list", func() bool {
		ok, _ := c.IsMember(ctx, 1, "dave")
		return !ok
	})
	fan := appdelivery.NewFanout(c, redisadapter.NewRecipients(rdb), redisadapter.NewPublisher(rdb))
	if err := fan.Deliver(ctx, chat.Message{ConvID: 1, ServerID: 1, Sender: "alice", SenderDevice: "phone"}); err != nil {
		t.Fatal(err)
	}
	select {
	case m := <-sub.Channel():
		var env proto.Envelope
		json.Unmarshal([]byte(m.Payload), &env)
		t.Fatalf("removed member still got %+v", env)
	case <-time.After(300 * time.Millisecond):
	}
}

// TestColdMissLoadsOnce (ZL-M7 A3, handbook ch12 "cache stampede"): 200 requests for a
// conversation nobody has asked about (a cold cache after a restart, or the instant after an
// invalidation) used to send 200 identical queries to Postgres at once. Single-flight makes the
// first miss load and every concurrent one wait for that result.
func TestColdMissLoadsOnce(t *testing.T) {
	c, _, _ := fixture(t, time.Hour, false)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 200 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if _, err := c.Members(context.Background(), 2); err != nil {
				t.Error(err)
			}
		}()
	}
	close(start)
	wg.Wait()
	if n := c.Loads(); n != 1 {
		t.Fatalf("200 concurrent cold reads ran %d Postgres loads, want 1", n)
	}
}

// TestLoadAfterInvalidationIsNotShared: a caller that arrives after an invalidation must not join
// a load that started before it, or it could get back the very member list the invalidation
// removed. The in-flight key carries the invalidation generation for that reason.
func TestLoadAfterInvalidationIsNotShared(t *testing.T) {
	c, _, _ := fixture(t, time.Hour, false)
	ctx := context.Background()
	if _, err := c.Members(ctx, 2); err != nil {
		t.Fatal(err)
	}
	c.Invalidate(2)
	if _, err := c.Members(ctx, 2); err != nil {
		t.Fatal(err)
	}
	if n := c.Loads(); n != 2 {
		t.Fatalf("loads = %d, want 2 (one before and one after the invalidation)", n)
	}
}
