package corehttp

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestCallErrorCarriesTheCoreCode: a core refusal must surface as "core: <code>", the code the
// session turns into the client's ERROR, and keep out_of_order's expected dev_seq. A reply
// without a code is treated as retryable, never as success.
func TestCallErrorCarriesTheCoreCode(t *testing.T) {
	resp := &http.Response{StatusCode: 409, Body: io.NopCloser(strings.NewReader(`{"code":"out_of_order","expect":7}`))}
	err := decodeResponse(resp, nil)
	var ce *CallError
	if !errors.As(err, &ce) || ce.Code != proto.CodeOutOfOrder || ce.Expect != 7 {
		t.Fatalf("err = %#v, want out_of_order expecting 7", err)
	}
	if err.Error() != "core: out_of_order" {
		t.Fatalf("Error() = %q", err.Error())
	}
	resp = &http.Response{StatusCode: 502, Body: io.NopCloser(strings.NewReader(`not json`))}
	if err := decodeResponse(resp, nil); err == nil || err.Error() != "core: "+proto.CodeRetry {
		t.Fatalf("codeless failure = %v, want core: retry", err)
	}
}
