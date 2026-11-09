package session

import "sync/atomic"

// CoreOrder decides which core a call tries first. Each call starts one core further along the
// list than the last (a rotating index, edge ④), then walks the rest in order, so load spreads
// over the cores and a call that has to fail over has a next one to go to. Safe for concurrent
// use: the counter is atomic and the list is never changed.
type CoreOrder struct {
	cores []string
	next  atomic.Uint64
}

// NewCoreOrder starts the rotation at the first core.
func NewCoreOrder(cores []string) *CoreOrder {
	return &CoreOrder{cores: cores}
}

// Next returns every core once, starting from the rotating index. The caller tries them in order
// and stops at the first final answer. With no cores it returns nothing.
func (o *CoreOrder) Next() []string {
	start := o.next.Add(1)
	if len(o.cores) == 0 {
		return nil
	}
	order := make([]string, len(o.cores))
	for i := range order {
		order[i] = o.cores[(start+uint64(i))%uint64(len(o.cores))]
	}
	return order
}
