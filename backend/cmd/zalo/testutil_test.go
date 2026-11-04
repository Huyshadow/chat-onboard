package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

// stdoutCapture collects everything the code under test prints to os.Stdout, which the role
// functions (runMigrate, runCert, the kafka subcommands, ...) write to directly. It is a file,
// not a pipe, so a write that has returned is already visible to String.
type stdoutCapture struct {
	f   *os.File
	old *os.File
}

// captureStdout redirects os.Stdout into a temp file until the test ends. Tests using it must
// not run in parallel.
func captureStdout(t *testing.T) *stdoutCapture {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "stdout")
	if err != nil {
		t.Fatal(err)
	}
	c := &stdoutCapture{f: f, old: os.Stdout}
	os.Stdout = f
	t.Cleanup(func() {
		os.Stdout = c.old
		f.Close()
	})
	return c
}

// String is everything printed so far.
func (c *stdoutCapture) String() string {
	b, _ := os.ReadFile(c.f.Name())
	return string(b)
}

// isolateEnv points every role at the test database and Redis DB (never the demo's) and
// empties them, and returns the Redis client.
func isolateEnv(t *testing.T) {
	t.Helper()
	t.Setenv("ZALO_PG", testenv.PGURL(t))
	testenv.Redis(t)
	t.Setenv("ZALO_REDIS_DB", fmt.Sprint(testenv.TestRedisDB))
}

// startRole runs fn (a role's Run function) in the background and returns a stop func that
// cancels its context ("SIGTERM") and fails the test unless the role returns nil in time.
func startRole(t *testing.T, name string, fn func(ctx context.Context) error) (stop func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- fn(ctx) }()
	var once sync.Once
	stop = func() {
		once.Do(func() {
			cancel()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("%s returned %v after shutdown, want nil", name, err)
				}
			case <-time.After(15 * time.Second):
				t.Errorf("%s did not return after its context was cancelled", name)
			}
		})
	}
	t.Cleanup(stop)
	return stop
}

// httpGet returns status and body, or status 0 and the error text.
func httpGet(url string) (int, string) {
	resp, err := http.Get(url)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, strings.TrimSpace(string(b))
}
