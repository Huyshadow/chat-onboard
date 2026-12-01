package sim

import (
	"context"
	"fmt"
	"math/rand/v2"
	"slices"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// conv is one conversation of the simulated graph.
type conv struct {
	ID      int64
	Members []int // user indexes
	Group   bool
}

// graph is who talks to whom. It is built from the seed alone, so a run can be repeated exactly.
//
// Shape (for N users): 1-1 chats with three neighbours at different distances (each user ends up in
// about six of them, like a real contact list where a few people get most messages); N/10 small
// groups of 3-8 (family, friends); N/100 work groups of 20-50; and one big group of up to 50 (the member cap), the
// fan-out stress every chat app has (a class, a company channel).
type graph struct {
	base   int64   // conv ids are base .. base+len(convs)-1
	convs  []conv  // by id - base
	byUser [][]int // user index → indexes into convs
	run    string
}

func buildGraph(n int, seed int64, base int64, run string) *graph {
	rng := rand.New(rand.NewPCG(uint64(seed), 0x5eed))
	g := &graph{base: base, byUser: make([][]int, n), run: run}
	add := func(members []int, group bool) {
		slices.Sort(members)
		members = slices.Compact(members)
		if len(members) < 2 {
			return
		}
		k := len(g.convs)
		g.convs = append(g.convs, conv{ID: base + int64(k), Members: members, Group: group})
		for _, u := range members {
			g.byUser[u] = append(g.byUser[u], k)
		}
	}
	seen := map[[2]int]bool{}
	for i := range n {
		for _, d := range []int{1, 7, n/3 + 5} {
			j := (i + d) % n
			p := [2]int{min(i, j), max(i, j)}
			if i == j || seen[p] {
				continue
			}
			seen[p] = true
			add([]int{i, j}, false)
		}
	}
	pick := func(size int) []int {
		return rng.Perm(n)[:min(size, n)]
	}
	for range n / 10 {
		add(pick(3+rng.IntN(6)), true)
	}
	for range n / 100 {
		add(pick(20+rng.IntN(31)), true)
	}
	if n >= 10 {
		add(pick(chat.MaxGroupMembers), true) // the member cap (50, spec §8.13)
	}
	return g
}

func (g *graph) user(i int) string { return fmt.Sprintf("sim-%s-u%d", g.run, i) }

// convOf returns the conversation with this id, or nil when it is not one of the run's.
func (g *graph) convOf(id int64) *conv {
	k := id - g.base
	if k < 0 || k >= int64(len(g.convs)) {
		return nil
	}
	return &g.convs[k]
}

// seed writes the membership into conv_members in one statement. Every core's membership cache
// hears about it through the conv_members NOTIFY trigger, as it would for a real "create group".
func (g *graph) seed(ctx context.Context, pg string) error {
	conn, err := pgx.Connect(ctx, pg)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	var ids []int64
	var users []string
	for _, c := range g.convs {
		for _, u := range c.Members {
			ids = append(ids, c.ID)
			users = append(users, g.user(u))
		}
	}
	_, err = conn.Exec(ctx, `INSERT INTO conv_members SELECT * FROM unnest($1::bigint[], $2::text[]) ON CONFLICT DO NOTHING`, ids, users)
	return err
}

// newBase picks a conv id range nobody else uses: per run, far above the demo's and load's ids.
func newBase(now time.Time) int64 {
	return 300_000_000_000 + now.Unix()%1_000_000*10_000
}

// stats describes the graph for the report.
type graphStats struct {
	Users     int `json:"users"`
	OneToOne  int `json:"one_to_one"`
	Groups    int `json:"groups"`
	BigGroup  int `json:"big_group_members"`
	AvgConvs  int `json:"avg_convs_per_user"`
	Members   int `json:"memberships"`
	ConvFirst int64
}

func (g *graph) stats() graphStats {
	s := graphStats{Users: len(g.byUser), ConvFirst: g.base}
	for _, c := range g.convs {
		s.Members += len(c.Members)
		if c.Group {
			s.Groups++
			s.BigGroup = max(s.BigGroup, len(c.Members))
		} else {
			s.OneToOne++
		}
	}
	if s.Users > 0 {
		s.AvgConvs = s.Members / s.Users
	}
	return s
}
