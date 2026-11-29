package reaction

import (
	"context"
	"errors"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// readStore answers AppendReactReads with a pts for every item but those named in drop (a dropped
// item has pts 0, as the Postgres store answers it) and records what it was asked.
type readStore struct {
	FrameStore
	user  string
	asked []reaction.ReadItem
	drop  map[int64]bool // by server_id
	next  int64
	err   error
}

func (f *readStore) AppendReactReads(_ context.Context, user string, items []reaction.ReadItem) ([]reaction.ReadResult, error) {
	f.user, f.asked = user, append(f.asked, items...)
	if f.err != nil {
		return nil, f.err
	}
	out := make([]reaction.ReadResult, len(items))
	for i, it := range items {
		out[i].Item = it
		if !f.drop[it.ServerID] {
			f.next++
			out[i].Pts = chat.UserPts{Pts: 100 + f.next, PtsCount: 1}
		}
	}
	return out, nil
}

// pusher records the pushes of my own log's updates to my other devices.
type pusher struct {
	users, except []string
	ups           []chat.Update
}

func (p *pusher) PushUpdate(_ context.Context, user, exceptDevice string, u chat.Update) error {
	p.users, p.except, p.ups = append(p.users, user), append(p.except, exceptDevice), append(p.ups, u)
	return nil
}

func readItems(n int) []reaction.ReadItem {
	out := make([]reaction.ReadItem, n)
	for i := range out {
		out[i] = reaction.ReadItem{ConvID: 7, ServerID: int64(i + 1), Rev: 3}
	}
	return out
}

// TestReactReadPushesExceptSendingDevice (v1/5): every item that wrote a row is pushed to MY other
// devices as a react_read update at its own pts, never to the device that sent it (its answer
// carries the pts). A dropped item (pts 0) is not pushed. The service never schedules react
// fan-out: nobody else's log has a row.
func TestReactReadPushesExceptSendingDevice(t *testing.T) {
	st := &readStore{drop: map[int64]bool{2: true}}
	push, rec := &pusher{}, &recorder{}
	s := NewService(Deps{Store: st, Fanout: rec, Pusher: push})
	res, err := s.ReactRead(context.Background(), alice, readItems(3))
	if err != nil || len(res) != 3 {
		t.Fatalf("ReactRead = %+v, %v", res, err)
	}
	if st.user != "alice" {
		t.Fatalf("store wrote to %q's log, want alice's (the caller's)", st.user)
	}
	if len(push.ups) != 2 {
		t.Fatalf("pushes = %+v, want the 2 written items", push.ups)
	}
	for i, u := range push.ups {
		want := []int64{1, 3}[i]
		if push.users[i] != "alice" || push.except[i] != "phone" {
			t.Fatalf("push %d to %s except %s, want alice's devices except phone", i, push.users[i], push.except[i])
		}
		if u.Kind != chat.UpdateReactRead || u.ConvID != 7 || u.ServerID != want || u.Rev != 3 || u.PtsCount != 1 ||
			u.Pts != 100+int64(i)+1 || u.ReactRead == nil || *u.ReactRead != (chat.ReactReadInfo{ServerID: want, Rev: 3}) {
			t.Fatalf("push %d = %+v (react_read %+v)", i, u, u.ReactRead)
		}
	}
	if len(rec.runs) != 0 {
		t.Fatalf("react fan-out scheduled %+v, want none", rec.runs)
	}
}

// TestReactReadRefusesMalformed: no items, more than reaction.MaxReadItems, an id or rev at or
// below 0 or a missing identity is a bad request and never reaches the store.
func TestReactReadRefusesMalformed(t *testing.T) {
	st := &readStore{}
	s := NewService(Deps{Store: st, Pusher: &pusher{}})
	for name, run := range map[string]func() error{
		"no items": func() error { _, err := s.ReactRead(context.Background(), alice, nil); return err },
		"51 items": func() error {
			_, err := s.ReactRead(context.Background(), alice, readItems(reaction.MaxReadItems+1))
			return err
		},
		"conv 0": func() error {
			_, err := s.ReactRead(context.Background(), alice, []reaction.ReadItem{{ServerID: 1, Rev: 1}})
			return err
		},
		"server 0": func() error {
			_, err := s.ReactRead(context.Background(), alice, []reaction.ReadItem{{ConvID: 1, Rev: 1}})
			return err
		},
		"rev 0": func() error {
			_, err := s.ReactRead(context.Background(), alice, []reaction.ReadItem{{ConvID: 1, ServerID: 1}})
			return err
		},
		"no device": func() error {
			_, err := s.ReactRead(context.Background(), reaction.Actor{User: "a"}, readItems(1))
			return err
		},
	} {
		if err := run(); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
	if len(st.asked) != 0 {
		t.Fatalf("store was asked %+v for a malformed request", st.asked)
	}
	if _, err := s.ReactRead(context.Background(), alice, readItems(reaction.MaxReadItems)); err != nil {
		t.Fatalf("50 items: %v, want accepted", err)
	}
}

// TestReactReadStoreErrorPushesNothing: when the write fails nothing is pushed (no pts exists).
func TestReactReadStoreErrorPushesNothing(t *testing.T) {
	push := &pusher{}
	s := NewService(Deps{Store: &readStore{err: errors.New("db down")}, Pusher: push})
	if _, err := s.ReactRead(context.Background(), alice, readItems(2)); err == nil {
		t.Fatal("want the store's error")
	}
	if len(push.ups) != 0 {
		t.Fatalf("pushed %+v after a failed write", push.ups)
	}
}
