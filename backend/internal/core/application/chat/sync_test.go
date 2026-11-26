package chat_test

// Shared fakes of this package's tests. The SYNC/INBOX use cases they once served are gone (v5).

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/chat"
)

// reader is a MessageReader that returns a fixed page and records how often it was asked.
type reader struct {
	rows  []chat.Message
	err   error
	calls int
}

func (r *reader) Range(_ context.Context, _, _ int64, _ int) ([]chat.Message, error) {
	r.calls++
	return r.rows, r.err
}

type allMembers bool

func (a allMembers) IsMember(context.Context, int64, string) (bool, error) { return bool(a), nil }

type memberErr struct{}

func (memberErr) IsMember(context.Context, int64, string) (bool, error) {
	return false, errors.New("db down")
}
