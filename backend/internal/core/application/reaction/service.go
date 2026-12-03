package reaction

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// ErrBadRequest: the request is malformed and will never succeed as sent.
var ErrBadRequest = errors.New("bad request")

// Deps are the ports the Service runs on. Fanout may be nil (no signals: other devices learn from
// their next pull).
type Deps struct {
	Store  FrameStore
	Fanout ReactScheduler
	// Now is the clock of a pull's synced_at and of the commit times on ACKs and signals; nil is time.Now.
	Now func() time.Time
}

// Service is the react use case.
type Service struct{ d Deps }

// NewService builds a Service.
func NewService(d Deps) *Service { return &Service{d: d} }

// Statuses of a BatchResult (the wire's REACT_ACK_BATCH statuses).
const (
	StatusOK          = "OK"
	StatusRateLimited = "RATE_LIMITED"
	StatusRetry       = "RETRY"
)

// BatchResult is the answer to one REACT batch. With Status OK, Msgs has one state per message of the
// batch (in first-appearance order; a message the actor cannot see has none) and Rejected the ops
// that could not apply. RATE_LIMITED decided nothing (RetryAfter says when to resend the same batch).
// Signals are what was pushed to the other devices: one item per message that really changed.
type BatchResult struct {
	Status     string
	RetryAfter time.Duration
	Msgs       []reaction.MsgState
	Rejected   []reaction.Rejected
	Signals    []chat.ReactSignalItem
	// ServerTs is the core's clock (Unix ms) after the last transaction of an OK batch: the ACK's server_ts.
	ServerTs int64
	// Replayed lists the client_react_ids of ops answered before (a resend): their ACK carries the message's CURRENT
	// rev, which may be later than the rev the op committed at. For observation only; the wire ACK does not carry it.
	Replayed []string
}

// ApplyBatch decides a REACT batch, one transaction per message, and answers with each message's
// counts. The order of work is the rate limit's contract (spec §4, plan P3):
//
//  1. every op must be well formed (no cap on the number of ops), else ErrBadRequest and nothing is decided;
//  2. dedupe: the ops' earlier answers (Priors). When the CS found the device over its budget
//     (overBudget > 0) and some op is NEW, the whole batch is RATE_LIMITED with that wait and nothing is
//     written; when every op is already known (a resend whose ACK was lost) the budget does not matter,
//     the resend gets its answer;
//  3. per message, in first-appearance order: all ops already answered (a replay) are answered from the
//     message's current state, the others go to ApplyMessage (one tx: FOR UPDATE, ops in order, rev + 1
//     per real change). A transaction failure answers the whole batch with an error (the handler turns
//     it into RETRY): the messages committed before it are safe to resend, their ids dedupe.
//
// After the commit, the REACT_SIGNAL of every changed message goes out through the scheduler, also
// for a batch that failed halfway (a resend would only replay and signal nothing).
func (s *Service) ApplyBatch(ctx context.Context, a reaction.Actor, conv int64, items []reaction.Item, overBudget time.Duration) (BatchResult, error) {
	if a.User == "" || a.Device == "" || conv <= 0 || len(items) == 0 {
		return BatchResult{}, ErrBadRequest
	}
	ids := make([]string, len(items))
	for i, it := range items {
		if !it.Valid() {
			return BatchResult{}, ErrBadRequest
		}
		ids[i] = it.ClientReactID
	}
	priors, err := s.d.Store.Priors(ctx, a, ids)
	if err != nil {
		return BatchResult{}, fmt.Errorf("react priors: %w", err)
	}
	if overBudget > 0 {
		for _, id := range ids {
			if _, seen := priors[id]; !seen {
				return BatchResult{Status: StatusRateLimited, RetryAfter: overBudget}, nil
			}
		}
	}

	// Group by message, in first-appearance order.
	var order []int64
	groups := map[int64][]reaction.Item{}
	for _, it := range items {
		if _, ok := groups[it.ServerID]; !ok {
			order = append(order, it.ServerID)
		}
		groups[it.ServerID] = append(groups[it.ServerID], it)
	}

	res := BatchResult{Status: StatusOK}
	for _, id := range ids {
		if _, seen := priors[id]; seen {
			res.Replayed = append(res.Replayed, id)
		}
	}
	outcomes := make(map[int64]reaction.MsgOutcome, len(order))
	var replayOnly []int64 // messages whose ops were all answered before: read their current state at once
	var failure error
	for _, sid := range order {
		grp := groups[sid]
		if allSeen(grp, priors) {
			replayOnly = append(replayOnly, sid)
			for _, it := range grp {
				st := reaction.Decide(reaction.ItemState{Prior: ptr(priors[it.ClientReactID]), Conv: conv}, it)
				if st.Status == reaction.StatusRejected {
					res.Rejected = append(res.Rejected, reaction.Rejected{ClientReactID: it.ClientReactID, Code: st.Code})
				}
			}
			continue
		}
		out, err := s.d.Store.ApplyMessage(ctx, a, conv, sid, grp)
		if err != nil {
			failure = fmt.Errorf("apply react message %d: %w", sid, err)
			break
		}
		outcomes[sid] = out
		res.Rejected = append(res.Rejected, out.Rejected...)
		if out.Changed && out.State != nil {
			// The clock is read after the message's transaction returned: the commit time of this rev.
			res.Signals = append(res.Signals, chat.ReactSignalItem{Msg: sid, Rev: out.State.Rev, By: a.User, Effect: out.Effect, CommitMs: s.now().UnixMilli()})
		}
	}
	s.signal(ctx, a, conv, res.Signals)
	if failure != nil {
		return BatchResult{}, failure
	}

	var replayed map[int64]reaction.MsgState
	if len(replayOnly) > 0 {
		states, err := s.d.Store.MsgStates(ctx, a.User, conv, replayOnly)
		if err != nil {
			return BatchResult{}, fmt.Errorf("react states: %w", err)
		}
		replayed = make(map[int64]reaction.MsgState, len(states))
		for _, st := range states {
			replayed[st.Msg] = st
		}
	}
	for _, sid := range order {
		if out, ok := outcomes[sid]; ok {
			if out.State != nil {
				res.Msgs = append(res.Msgs, *out.State)
			}
		} else if st, ok := replayed[sid]; ok {
			res.Msgs = append(res.Msgs, st)
		}
	}
	res.ServerTs = s.now().UnixMilli()
	return res, nil
}

// now is the core's clock (Deps.Now; nil is time.Now), shared by commit times and a pull's synced_at.
func (s *Service) now() time.Time {
	if s.d.Now != nil {
		return s.d.Now()
	}
	return time.Now()
}

// signal pushes the REACT_SIGNAL of the changed messages, best-effort and after the commit.
func (s *Service) signal(ctx context.Context, a reaction.Actor, conv int64, items []chat.ReactSignalItem) {
	if s.d.Fanout == nil || len(items) == 0 {
		return
	}
	members, err := s.d.Store.MemberCount(ctx, conv)
	if err != nil {
		// The count only picks the CS's throttle; assume a big group so a burst is still bounded.
		slog.Warn("react signal: member count failed; signalling as a big group", "conv", conv, "err", err)
		members = bigGroupFallback
	}
	s.d.Fanout.ScheduleReactSignal(ctx, conv, members, a, items)
}

// bigGroupFallback is the member count assumed when the store cannot say: above every throttle bypass.
const bigGroupFallback = 1 << 20

func allSeen(items []reaction.Item, priors map[string]reaction.Prior) bool {
	for _, it := range items {
		if _, ok := priors[it.ClientReactID]; !ok {
			return false
		}
	}
	return true
}

func ptr[T any](v T) *T { return &v }

// Reacts returns the published react catalogue. Any signed-in device may read it.
func (s *Service) Reacts(ctx context.Context, a reaction.Actor) ([]React, error) {
	if a.User == "" || a.Device == "" {
		return nil, ErrBadRequest
	}
	list, err := s.d.Store.Reacts(ctx)
	if err != nil {
		return nil, fmt.Errorf("reacts: %w", err)
	}
	return list, nil
}
