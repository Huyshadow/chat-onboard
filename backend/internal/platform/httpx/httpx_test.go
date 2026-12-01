package httpx

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestDecodeBodyIsCapped: a body larger than one frame must fail instead of being buffered
// whole (the memory DoS the cap exists for), while a normal body decodes.
func TestDecodeBodyIsCapped(t *testing.T) {
	var v struct{ A string }
	ok := httptest.NewRequest("POST", "/", strings.NewReader(`{"A":"x"}`))
	if err := DecodeBody(ok, &v); err != nil || v.A != "x" {
		t.Fatalf("small body: %v %+v", err, v)
	}
	big := `{"A":"` + strings.Repeat("a", proto.MaxFrame+10) + `"}`
	if err := DecodeBody(httptest.NewRequest("POST", "/", strings.NewReader(big)), &v); err == nil {
		t.Fatal("a body over MaxFrame decoded")
	}
}

// TestWriteErrShape: the core's refusal reaches the CS as JSON with the status and the
// proto.ErrorMsg fields the CS parses back into a client ERROR.
func TestWriteErrShape(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteErr(rec, http.StatusConflict, proto.ErrorMsg{Code: proto.CodeIDReused, Ref: "c-4"})
	if rec.Code != 409 || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status %d, content-type %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if !strings.Contains(rec.Body.String(), `"id_reused"`) || !strings.Contains(rec.Body.String(), `"c-4"`) {
		t.Fatalf("body = %s", rec.Body.String())
	}
	rec = httptest.NewRecorder()
	WriteJSON(rec, 200, map[string]int{"n": 1})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"n":1}` {
		t.Fatalf("WriteJSON = %d %s", rec.Code, rec.Body.String())
	}
}

// TestNewClientTimeoutBoundsTheCall: a hung peer must not hold a request past the timeout, and
// every client must share one transport so sockets are reused.
func TestNewClientTimeoutBoundsTheCall(t *testing.T) {
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-block }))
	defer srv.Close()
	defer close(block)
	c := NewClient(100 * time.Millisecond)
	start := time.Now()
	if _, err := c.Get(srv.URL); err == nil {
		t.Fatal("call to a hung peer succeeded")
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("timeout not enforced: %v", time.Since(start))
	}
	if NewClient(time.Second).Transport != c.Transport {
		t.Fatal("clients do not share a transport")
	}
}
