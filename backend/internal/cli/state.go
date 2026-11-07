package cli

import (
	"github.com/huydang/backend/internal/client/adapters/filesystem"
	appclient "github.com/huydang/backend/internal/client/application"
	"github.com/huydang/backend/internal/contract/proto"
)

// The client's cursor and outbox rules now live in client/application and its file in
// client/adapters/filesystem. This file is the delegating wrapper that keeps the rest of the
// package (and the load/sim tools) compiling on proto.SendMsg until the engine moves too (R9b).

// Verdict is what the client decides about an incoming seq for a conversation.
type Verdict = appclient.Verdict

const (
	Next      = appclient.Next
	Duplicate = appclient.Duplicate
	Gap       = appclient.Gap
)

// State is the application State seen through proto.SendMsg. The embedded State supplies the
// cursor methods and the Inc field unchanged; the outbox methods are re-declared on the wire type.
type State struct{ *appclient.State }

// LoadState reads the state file, or starts empty if this device has never run.
func LoadState(path string) (*State, error) {
	in, err := appclient.LoadState(filesystem.NewFileStateStore(path))
	if err != nil {
		return nil, err
	}
	return &State{in}, nil
}

// Enqueue numbers a message with the conversation's next dev_seq and appends it to the outbox.
func (s *State) Enqueue(m proto.SendMsg) proto.SendMsg { return wire(s.State.Enqueue(pending(m))) }

// Pending returns the conversation's unsent messages, oldest first (a copy).
func (s *State) Pending(conv int64) []proto.SendMsg {
	var out []proto.SendMsg
	for _, m := range s.State.Pending(conv) {
		out = append(out, wire(m))
	}
	return out
}

// Head returns the oldest unsent message of one conversation.
func (s *State) Head(conv int64) (proto.SendMsg, bool) {
	m, ok := s.State.Head(conv)
	return wire(m), ok
}

// Find returns a pending message by id.
func (s *State) Find(id string) (proto.SendMsg, bool) {
	m, ok := s.State.Find(id)
	return wire(m), ok
}
