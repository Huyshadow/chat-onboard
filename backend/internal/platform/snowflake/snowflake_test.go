package snowflake

import (
	"errors"
	"sync"
	"testing"
	"time"
)

// fakeClock returns now() from a list of times, one per read, sticking at the last.
type fakeClock struct {
	mu    sync.Mutex
	times []time.Time
	reads int
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	i := min(c.reads, len(c.times)-1)
	c.reads++
	return c.times[i]
}

func TestLayout(t *testing.T) {
	g, err := New(3, func() time.Time { return Epoch.Add(5 * time.Millisecond) })
	if err != nil {
		t.Fatal(err)
	}
	id, err := g.Next()
	if err != nil {
		t.Fatal(err)
	}
	ms, node, seq := Parts(id)
	if ms != 5 || node != 3 || seq != 0 {
		t.Fatalf("Parts(%d) = (%d, %d, %d), want (5, 3, 0)", id, ms, node, seq)
	}
	if id >= 1<<53 {
		t.Fatalf("id %d is not below 2^53", id)
	}
}

func TestNodeOutOfRange(t *testing.T) {
	for _, n := range []int{-1, 16} {
		if _, err := New(n, time.Now); err == nil {
			t.Fatalf("New(%d) accepted", n)
		}
	}
}

func TestSequenceOverflowWaitsNextMs(t *testing.T) {
	t0 := Epoch.Add(10 * time.Millisecond)
	times := make([]time.Time, 300)
	for i := range times {
		times[i] = t0
	}
	times = append(times, t0.Add(time.Millisecond))
	c := &fakeClock{times: times}
	// The clock moves to the next ms only after it was read 300 times, which is more than 256 ids need.
	g, _ := New(1, c.now)
	g.sleep = func(time.Duration) {}
	var last int64
	for i := 0; i < 257; i++ {
		id, err := g.Next()
		if err != nil {
			t.Fatal(err)
		}
		if id <= last {
			t.Fatalf("id %d not above %d", id, last)
		}
		last = id
	}
	ms, _, seq := Parts(last)
	if ms != 11 || seq != 0 {
		t.Fatalf("257th id = (ms %d, seq %d), want (11, 0)", ms, seq)
	}
}

func TestClockBackWaits(t *testing.T) {
	t0 := Epoch.Add(100 * time.Millisecond)
	c := &fakeClock{times: []time.Time{t0, t0.Add(-2 * time.Millisecond), t0.Add(-time.Millisecond), t0, t0.Add(time.Millisecond)}}
	g, _ := New(1, c.now)
	g.sleep = func(time.Duration) {}
	a, _ := g.Next()
	b, err := g.Next()
	if err != nil {
		t.Fatal(err)
	}
	if b <= a {
		t.Fatalf("id after clock back %d not above %d", b, a)
	}
}

func TestClockBackOver5sFails(t *testing.T) {
	t0 := Epoch.Add(time.Hour)
	c := &fakeClock{times: []time.Time{t0, t0.Add(-6 * time.Second)}}
	g, _ := New(1, c.now)
	g.sleep = func(time.Duration) {}
	if _, err := g.Next(); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Next(); !errors.Is(err, ErrClockBack) {
		t.Fatalf("err = %v, want ErrClockBack", err)
	}
}

func TestMonotonicConcurrent(t *testing.T) {
	g, _ := New(2, time.Now)
	var mu sync.Mutex
	seen := make(map[int64]bool, 80_000)
	var wg sync.WaitGroup
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ids := make([]int64, 0, 10_000)
			for i := 0; i < 10_000; i++ {
				id, err := g.Next()
				if err != nil {
					t.Error(err)
					return
				}
				ids = append(ids, id)
			}
			mu.Lock()
			defer mu.Unlock()
			for _, id := range ids {
				if seen[id] {
					t.Errorf("duplicate id %d", id)
				}
				seen[id] = true
			}
		}()
	}
	wg.Wait()
}
