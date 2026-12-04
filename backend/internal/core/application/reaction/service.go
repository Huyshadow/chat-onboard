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
// their next log read).
type Deps struct {
	Store  FrameStore
	Fanout ReactScheduler
	// Now is the clock of the commit times on ACKs and signals; nil is time.Now.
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

// BatchResult is the answer to one REACT batch. With Status OK, Ops has one result per op of the batch,
// in the batch's order: the seq of its react_ops row (a replay: the seq of its first commit) or its
// rejection code. Rejected lists the rejected ones. RATE_LIMITED decided nothing (RetryAfter says when to
// resend the same batch). Signals are what was pushed to the other devices: one item per message that
// really changed, its Seq field carrying the highest seq that changed reactions.
type BatchResult struct {
	Status     string
	RetryAfter time.Duration
	Ops        []reaction.OpResult
	Rejected   []reaction.Rejected
	Signals    []chat.ReactSignalItem
	// ServerTs is the core's clock (Unix ms) after the last transaction of an OK batch: the ACK's server_ts.
	ServerTs int64
	// Replayed lists the client_react_ids of ops answered before (a resend): they answer the seq of their
	// first commit and write nothing. For observation only; the wire ACK does not carry it.
	Replayed []string
}

// ApplyBatch decides a REACT batch, one transaction per message, and answers with each op's seq. The
// order of work is the rate limit's contract (spec §4, plan P3):
//
//  1. every op must be well formed and one message may have at most reaction.MaxRowsPerTx ops (no other cap
//     on the number of ops), else ErrBadRequest and nothing is decided;
//  2. dedupe: the ops' earlier answers (Priors). When the CS found the device over its budget
//     (overBudget > 0) and some op is NEW, the whole batch is RATE_LIMITED with that wait and nothing is
//     written; when every op is already known (a resend whose ACK was lost) the budget does not matter,
//     the resend gets its answer;
//  3. per message, in first-appearance order: all ops already answered (a replay) are answered from their
//     stored row (Priors: status, code and seq), the others go to ApplyMessage (one tx: no message lock,
//     the actor's advisory lock, one row per op). A transaction failure answers the whole batch with an
//     error (the handler turns it into RETRY): the messages committed before it are safe to resend,
//     their ids dedupe.
//
// After the commit, the REACT_SIGNAL of every changed message goes out through the scheduler, also
// for a batch that failed halfway (a resend would only replay and signal nothing).
func (s *Service) ApplyBatch(ctx context.Context, a reaction.Actor, conv int64, items []reaction.Item, overBudget time.Duration) (BatchResult, error) {
	if a.User == "" || a.Device == "" || conv <= 0 || len(items) == 0 {
		return BatchResult{}, ErrBadRequest
	}
	ids := make([]string, len(items))
	perMessage := map[int64]int{}
	for i, it := range items {
		// A message's ops are one transaction and a transaction numbers its rows 0..MaxRowsPerTx-1 (the
		// seq is txid * 4096 + ordinal), so more ops than that on one message cannot be written.
		if perMessage[it.ServerID]++; !it.Valid() || perMessage[it.ServerID] > reaction.MaxRowsPerTx {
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
	answers := make(map[string]reaction.OpResult, len(items)) // by client_react_id
	var failure error
	for _, sid := range order {
		grp := groups[sid]
		if allSeen(grp, priors) {
			for _, it := range grp {
				d := reaction.Decide(reaction.ItemState{Prior: ptr(priors[it.ClientReactID]), Conv: conv}, it)
				answers[it.ClientReactID] = reaction.OpResult{ClientReactID: it.ClientReactID, Seq: d.Seq, Status: d.Status, Code: d.Code, Outcome: reaction.OutcomeOf(d)}
			}
			continue
		}
		out, err := s.d.Store.ApplyMessage(ctx, a, conv, sid, grp)
		if err != nil {
			failure = fmt.Errorf("apply react message %d: %w", sid, err)
			break
		}
		for _, op := range out.Ops {
			answers[op.ClientReactID] = op
		}
		if out.Signal != nil {
			// The clock is read after the message's transaction returned: the commit time of this seq.
			sig := *out.Signal
			sig.CommitMs = s.now().UnixMilli()
			res.Signals = append(res.Signals, sig)
		}
	}
	s.signal(ctx, a, conv, res.Signals)
	if failure != nil {
		return BatchResult{}, failure
	}

	for _, it := range items {
		op := answers[it.ClientReactID]
		res.Ops = append(res.Ops, op)
		if op.Status == reaction.StatusRejected {
			res.Rejected = append(res.Rejected, reaction.Rejected{ClientReactID: op.ClientReactID, Code: op.Code})
		}
	}
	res.ServerTs = s.now().UnixMilli()
	return res, nil
}

// now is the core's clock (Deps.Now; nil is time.Now), used for the commit times on ACKs and signals.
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
