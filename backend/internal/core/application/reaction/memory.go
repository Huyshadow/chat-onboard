package reaction

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// MemoryStore is a FrameStore in memory with the same semantics as the Postgres one: one lock
// stands in for the message row's FOR UPDATE, so ops on one message are decided one at a time.
// It passes RunStoreContract, like Postgres, and serves tests that need a real store without a
// database. It is also its own StoreFixture.
type MemoryStore struct {
	mu       sync.Mutex
	reacts   map[string]string // published react id -> key
	members  map[int64]map[string]bool
	messages map[[2]int64]*memMessage
	events   map[int64][]memEvent // in event_seq order; pruning removes a prefix
	next     map[int64]int64      // conv -> next event_seq (conv_event_counter)
	priors   map[[3]string]reaction.Prior

	// Now stamps events (created_at); tests move it to age them. Defaults to time.Now.
	Now func() time.Time
}

// memEvent is an event with what Postgres keeps beside it: when it was written, and whether its
// outbox row is still there (fan-out not finished).
type memEvent struct {
	reaction.Event
	at      time.Time
	pending bool
}

type memMessage struct {
	recalled bool
	counts   map[[2]string]int64 // (user, react key) -> taps
	revision int64
}

// NewMemoryStore returns an empty store whose catalogue publishes reacts (id -> key).
func NewMemoryStore(reacts map[string]string) *MemoryStore {
	return &MemoryStore{reacts: reacts, members: map[int64]map[string]bool{},
		messages: map[[2]int64]*memMessage{}, events: map[int64][]memEvent{}, next: map[int64]int64{},
		priors: map[[3]string]reaction.Prior{}, Now: time.Now}
}

// appendEvent numbers e from the conversation's counter and logs it with its outbox row. The
// caller holds mu.
func (m *MemoryStore) appendEvent(e reaction.Event) reaction.Event {
	if m.next[e.Conv] == 0 {
		m.next[e.Conv] = 1
	}
	e.EventSeq = m.next[e.Conv]
	m.next[e.Conv]++
	m.events[e.Conv] = append(m.events[e.Conv], memEvent{Event: e, at: m.Now(), pending: true})
	return e
}

// Reacts implements FrameStore. The memory catalogue holds only id -> key, so each row is drawn the
// way the migration seeds the defaults: an svg at reacts/<key>/1.svg with a placeholder hash.
func (m *MemoryStore) Reacts(context.Context) ([]React, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]React, 0, len(m.reacts))
	for id, key := range m.reacts {
		out = append(out, React{ID: id, Key: key, Renderer: "svg", StaticPath: "reacts/" + key + "/1.svg", SHA256: strings.Repeat("0", 64)})
	}
	slices.SortFunc(out, func(a, b React) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}

// AddMember makes user an active member of conv.
func (m *MemoryStore) AddMember(conv int64, user string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.members[conv] == nil {
		m.members[conv] = map[string]bool{}
	}
	m.members[conv][user] = true
}

// RemoveMember makes user leave conv.
func (m *MemoryStore) RemoveMember(conv int64, user string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.members[conv], user)
}

// AddMessage creates message seq of conv and its message_created event.
func (m *MemoryStore) AddMessage(conv, seq int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.messages[[2]int64{conv, seq}] = &memMessage{counts: map[[2]string]int64{}}
	m.appendEvent(reaction.Event{Conv: conv, Kind: reaction.EventMessageCreated, MessageSeq: seq})
}

// Delivered finishes fan-out of every event of conv: their outbox rows go.
func (m *MemoryStore) Delivered(conv int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.events[conv] {
		m.events[conv][i].pending = false
	}
}

// Recall marks a message recalled and drops its reacts (blankRecalled does the same in Postgres).
func (m *MemoryStore) Recall(conv, seq int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if msg := m.messages[[2]int64{conv, seq}]; msg != nil {
		msg.recalled, msg.counts = true, map[[2]string]int64{}
	}
}

// Apply implements FrameStore.
func (m *MemoryStore) Apply(_ context.Context, a reaction.Actor, op reaction.ReactOp,
	decide func(reaction.ReactState) reaction.Decision) (reaction.Decision, *reaction.Event, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := [3]string{a.User, a.Device, op.OpID}
	st := reaction.ReactState{Member: m.members[op.Conv][a.User], Reacts: map[string]string{}}
	if p, ok := m.priors[key]; ok {
		st.Prior = &p
	}
	reactKey, published := m.reacts[op.ReactID]
	if published {
		st.Reacts[op.ReactID] = reactKey
	}
	msg := m.messages[[2]int64{op.Conv, op.Seq}]
	if msg != nil {
		st.Exists, st.Recalled, st.Revision = true, msg.recalled, msg.revision
		st.Count = msg.counts[[2]string{a.User, reactKey}]
		for k := range msg.counts {
			st.HasReacts = st.HasReacts || k[0] == a.User
		}
	}
	d := decide(st)
	if !d.Write {
		return d, nil, nil
	}
	d.EventSeq = m.next[op.Conv]
	if d.EventSeq == 0 {
		d.EventSeq = 1
	}
	ev := m.appendEvent(reaction.EventFor(op, a, d, d.EventSeq))
	if d.Code == reaction.Applied {
		if op.Kind == reaction.OpClear {
			for k := range msg.counts {
				if k[0] == a.User {
					delete(msg.counts, k)
				}
			}
		} else {
			msg.counts[[2]string{a.User, d.ReactKey}] = d.Count
		}
		msg.revision = d.Revision
	}
	m.priors[key] = reaction.PriorOf(ev)
	return d, &ev, nil
}

// Counts returns the message's counts as "user key=count", sorted: the store contract compares
// them with what Postgres keeps.
func (m *MemoryStore) Counts(_ context.Context, conv, seq int64) ([]string, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	msg := m.messages[[2]int64{conv, seq}]
	if msg == nil {
		return nil, 0, nil
	}
	out := []string{}
	for k, n := range msg.counts {
		out = append(out, countLine(k[0], k[1], n))
	}
	slices.Sort(out)
	return out, msg.revision, nil
}

// EventsAfter implements FrameStore.
func (m *MemoryStore) EventsAfter(_ context.Context, conv, after, through int64, limit int) ([]reaction.Event, int64, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	all := m.events[conv]
	var high, pruned int64
	if len(all) > 0 {
		high, pruned = all[len(all)-1].EventSeq, all[0].EventSeq-1
	}
	after = max(after, pruned)
	var out []reaction.Event
	for _, e := range all {
		if e.EventSeq > after && (through == 0 || e.EventSeq <= through) && len(out) < limit {
			out = append(out, e.Event)
		}
	}
	return out, high, pruned, nil
}

// PruneEvents implements FrameStore: per conversation, the prefix of events before the first one
// that must stay (written at or after before, still in the outbox, or the newest), at most batch
// in all. A pruned op's id goes with it, as the dedupe index's row does in Postgres.
func (m *MemoryStore) PruneEvents(_ context.Context, before time.Time, batch int) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	for conv, all := range m.events {
		cut := 0
		for cut < len(all)-1 && int(n) < batch && all[cut].at.Before(before) && !all[cut].pending {
			if e := all[cut].Event; e.Kind != reaction.EventMessageCreated {
				delete(m.priors, [3]string{e.ActorUser, e.ActorDevice, e.OpID})
			}
			cut++
			n++
		}
		m.events[conv] = all[cut:]
	}
	return n, nil
}

// IsMember implements FrameStore.
func (m *MemoryStore) IsMember(_ context.Context, conv int64, user string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.members[conv][user], nil
}
