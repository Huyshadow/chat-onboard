package reaction

import (
	"context"
	"errors"
	"testing"

	"github.com/huydang/backend/internal/domain/reaction"
)

// logStore records what Log asked the store and answers a canned page.
type logStore struct {
	FrameStore
	user        string
	conv, since int64
	limit       int
	page        reaction.LogPage
	err         error
	calls       int
}

func (s *logStore) Log(_ context.Context, user string, conv, since int64, limit int) (reaction.LogPage, error) {
	s.calls++
	s.user, s.conv, s.since, s.limit = user, conv, since, limit
	return s.page, s.err
}

// TestServiceLogPassesTheReadToTheStore: the actor's user, the chat and the cursor reach the store as
// given; a limit of 0 means the default and one over the maximum is capped, never refused; the page comes
// back unchanged.
func TestServiceLogPassesTheReadToTheStore(t *testing.T) {
	for _, tc := range []struct{ limit, want int }{{0, 500}, {1, 1}, {500, 500}, {501, 500}, {10_000, 500}} {
		st := &logStore{page: reaction.LogPage{LastSeq: 9, LogStartSeq: 3, More: true}}
		page, err := NewService(Deps{Store: st}).Log(context.Background(), reaction.Actor{User: "alice", Device: "pc"}, 7, 4, tc.limit)
		if err != nil || page.LastSeq != 9 || page.LogStartSeq != 3 || !page.More {
			t.Fatalf("limit %d: page %+v, err %v", tc.limit, page, err)
		}
		if st.user != "alice" || st.conv != 7 || st.since != 4 || st.limit != tc.want {
			t.Errorf("limit %d: store got user %q conv %d since %d limit %d, want alice 7 4 %d", tc.limit, st.user, st.conv, st.since, st.limit, tc.want)
		}
	}
}

// TestServiceLogRefusesMalformedReads: no user, no chat, a negative cursor or limit are ErrBadRequest
// and the store is never called; a store failure is wrapped, not turned into a bad request.
func TestServiceLogRefusesMalformedReads(t *testing.T) {
	st := &logStore{}
	svc := NewService(Deps{Store: st})
	for name, c := range map[string]struct {
		user        string
		conv, since int64
		limit       int
	}{
		"no user":        {"", 1, 0, 10},
		"no chat":        {"alice", 0, 0, 10},
		"negative chat":  {"alice", -1, 0, 10},
		"negative since": {"alice", 1, -1, 10},
		"negative limit": {"alice", 1, 0, -1},
	} {
		if _, err := svc.Log(context.Background(), reaction.Actor{User: c.user}, c.conv, c.since, c.limit); !errors.Is(err, ErrBadRequest) {
			t.Errorf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
	if st.calls != 0 {
		t.Errorf("the store was called %d times for malformed reads", st.calls)
	}
	boom := errors.New("boom")
	st.err = boom
	if _, err := svc.Log(context.Background(), reaction.Actor{User: "alice"}, 1, 0, 10); !errors.Is(err, boom) || errors.Is(err, ErrBadRequest) {
		t.Errorf("store failure: err = %v, want the store's error and not ErrBadRequest", err)
	}
}
