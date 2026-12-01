package postgres

import (
	"context"
	"fmt"
	"math/rand/v2"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/reaction"
)

// BenchmarkAppendP99_10GroupsOf50 (spec §10 F2, Ruling R4): the append cost with 10 groups of 50
// members that SHARE members (group g holds users bp-(5g)..bp-(5g+49) of 100, so every user is in
// 10 groups and every pair of neighbouring groups shares 45), while 32 workers send, react and
// read at once. It is a measurement, not a gate: it prints the p50 and p99 of each operation and
// of the three together (the append p99 is the "send" line). The user_pts rows are the contended
// part: each write locks its 50 members' rows, last and sorted (F2c).
//
//	go test -p 1 -bench AppendP99 -benchtime 3000x -run '^$' ./internal/core/adapters/postgres
func BenchmarkAppendP99_10GroupsOf50(b *testing.B) {
	const groups, size, nUsers, workers = 10, 50, 100, 32
	ctx := context.Background()
	st := open(b)
	convs := make([]int64, groups)
	members := make([][]string, groups)
	for g := range groups {
		convs[g] = int64(8100 + g)
		for i := range size {
			members[g] = append(members[g], fmt.Sprintf("bp-%d", (5*g+i)%nUsers))
		}
	}
	resetConvs(b, st, convs...)
	for g, c := range convs {
		addMembers(b, st, c, members[g]...)
	}
	frames := NewFrames(st.Pool)
	next := make([]atomic.Int64, groups)      // server_ids handed out per conversation
	committed := make([]atomic.Int64, groups) // the highest server_id of a send that has committed

	var mu sync.Mutex
	lat := map[string][]time.Duration{}
	record := func(kind string, d time.Duration) {
		mu.Lock()
		lat[kind] = append(lat[kind], d)
		mu.Unlock()
	}
	var failures atomic.Int64
	fail := func(what string, err error) {
		if failures.Add(1) <= 3 {
			b.Errorf("%s: %v", what, err)
		}
	}

	var ops atomic.Int64
	b.ResetTimer()
	var wg sync.WaitGroup
	for w := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rng := rand.New(rand.NewPCG(uint64(w), 42))
			for {
				n := ops.Add(1)
				if n > int64(b.N) {
					return
				}
				g := rng.IntN(groups)
				conv, ms := convs[g], members[g]
				who := ms[rng.IntN(size)]
				top := committed[g].Load()
				kind := [...]string{"send", "react", "read"}[n%3]
				if top == 0 {
					kind = "send" // nothing to react to or read yet
				}
				start := time.Now()
				switch kind {
				case "send":
					sid := next[g].Add(1)
					_, _, err := st.Append(ctx, chat.NewMessage{ConvID: conv, ServerID: sid, Epoch: 1,
						Partition: conversation.PartitionOf(conv), SenderUser: who, SenderDevice: "pc",
						ClientMsgID: fmt.Sprintf("bp-%d-%d", w, n), Body: "x"})
					if err != nil {
						fail("send", err)
						continue
					}
					for { // committed only moves up
						cur := committed[g].Load()
						if sid <= cur || committed[g].CompareAndSwap(cur, sid) {
							break
						}
					}
				case "react":
					key := [...]string{"like", "heart", "haha"}[rng.IntN(3)]
					sid := 1 + rng.Int64N(top)
					_, err := frames.ApplyMessage(ctx, reaction.Actor{User: who, Device: "pc"}, conv, sid, []reaction.Item{
						{ClientReactID: fmt.Sprintf("bp-r-%d-%d", w, n), ServerID: sid, ReactKey: key, Op: reaction.OpAdd}})
					if err != nil {
						fail("react", err)
						continue
					}
				case "read":
					if _, _, err := st.AppendRead(ctx, who, conv, 1+rng.Int64N(top), time.Now()); err != nil {
						fail("read", err)
						continue
					}
				}
				d := time.Since(start)
				record(kind, d)
				record("all", d)
			}
		}()
	}
	wg.Wait()
	b.StopTimer()

	for _, kind := range []string{"send", "react", "read", "all"} {
		ds := lat[kind]
		if len(ds) == 0 {
			continue
		}
		slices.Sort(ds)
		p50, p99 := ds[len(ds)*50/100], ds[min(len(ds)-1, len(ds)*99/100)]
		b.Logf("%-5s n=%-5d p50=%v p99=%v", kind, len(ds), p50.Round(10*time.Microsecond), p99.Round(10*time.Microsecond))
		b.ReportMetric(float64(p50.Microseconds())/1000, kind+"-p50-ms")
		b.ReportMetric(float64(p99.Microseconds())/1000, kind+"-p99-ms")
	}
}
