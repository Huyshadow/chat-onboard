package tcp

import (
	"net"
	"testing"
	"time"
)

// TestLagWriterDoesNotBlockAfterDeath (finding #5): once the socket write fails, Write must
// fail fast instead of filling the queue and then blocking forever (while the caller holds
// the client mutex, which deadlocked the session's cleanup).
func TestLagWriterDoesNotBlockAfterDeath(t *testing.T) {
	a, b := net.Pipe()
	b.Close()
	w := newLagWriter(a, time.Millisecond)
	defer w.stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 3000 {
			w.Write([]byte("x"))
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Write blocked after the socket died")
	}
}
