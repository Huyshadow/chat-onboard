// Package httpx holds the few HTTP helpers every server and client in the core path shares
// (ZL-M6): one connection-reusing transport, a size-capped JSON decoder, and the JSON/ERROR
// writers. Before this, the router and the media service each had their own copies, and three
// of the router's four decoders read bodies with no size cap at all (audit S2).
package httpx

import (
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// transport is shared by every client this process builds. The default transport keeps only 2
// idle connections per host, so a burst of CS→core calls opened and closed a TCP connection
// each time and left thousands of sockets in TIME_WAIT (audit P2). One pool per process, sized
// for the handful of cores a CS talks to, makes every call after the first reuse a socket.
var transport = &http.Transport{
	Proxy:               http.ProxyFromEnvironment,
	MaxIdleConns:        200,
	MaxIdleConnsPerHost: 100,
	IdleConnTimeout:     90 * time.Second,
}

// NewClient returns a client on the shared transport. timeout bounds the whole call, so one
// dead peer can't tie up a request (edges ④ and ⑤ both retry elsewhere on failure).
func NewClient(timeout time.Duration) *http.Client {
	return &http.Client{Transport: transport, Timeout: timeout}
}

// DecodeBody reads one JSON value of at most proto.MaxFrame bytes into v. Anything a client
// sends ends up in a frame, so a body bigger than a frame is never legitimate; without the cap
// json.Decoder buffers the whole value in memory before failing (a cheap memory DoS).
func DecodeBody(r *http.Request, v any) error {
	return json.NewDecoder(io.LimitReader(r.Body, proto.MaxFrame)).Decode(v)
}

// WriteJSON sends v with a status code.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

// WriteErr sends a proto.ErrorMsg, the same shape the CS forwards to the client as ERROR.
func WriteErr(w http.ResponseWriter, status int, e proto.ErrorMsg) {
	WriteJSON(w, status, e)
}
