package application

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
)

// StateStore persists a device's StateSnapshot. Load returns an empty snapshot (and no error)
// when nothing has been saved yet. Save is durable: when it returns, the snapshot survives a power
// cut. SaveLazy is atomic but not durable, for changes whose loss is harmless (see State.SaveLazy).
type StateStore interface {
	Load() (StateSnapshot, error)
	Save(StateSnapshot) error
	SaveLazy(StateSnapshot) error
}

// Crypto is one device's end-to-end encryption: its keys, its pairwise sessions and the sender
// keys of every conversation. The implementation is client/adapters/cryptosession.
type Crypto interface {
	WasE2EE(conv int64) bool
	IsE2EE(ctx context.Context, conv int64) (bool, error)
	Mode(ctx context.Context, conv int64) (since int64, on bool, err error)
	Enable(ctx context.Context, conv int64) (int64, error)
	Seal(ctx context.Context, conv int64, plaintext []byte) ([]byte, error)
	Open(ctx context.Context, m chat.Message) ([]byte, error)
	FetchMail(ctx context.Context) error
	SafetyNumber(ctx context.Context, peer string) (string, bool, error)
	Pin(ctx context.Context, peer string) error
	Close()
}
