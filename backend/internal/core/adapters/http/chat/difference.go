package chat

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	identitydom "github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
)

// The getDifference limiter (v1, spec §6.1 "429 + Retry-After"): per user, 5 calls a second with
// a burst of 10. A client calls getDifference on a pts gap, after a missing ACK pts and on
// reconnect, so 10 at once covers a reconnect storm; a client looping faster is a bug.
const (
	DifferenceRate  = 5
	DifferenceBurst = 10
)

// DifferenceConfig is what the getDifference / history handler needs.
type DifferenceConfig struct {
	Service *appchat.DifferenceService
	// AuthSecret, when set, makes identity come from a Bearer device token only, exactly like
	// /media: clients call these endpoints directly, not through a CS, so no CS signs for them.
	AuthSecret []byte
	// Rate and Burst are the per-user limiter; 0 means DifferenceRate / DifferenceBurst.
	Rate  float64
	Burst int
	// Now is the limiter's clock; nil means time.Now.
	Now func() time.Time
}

// DifferenceHandler serves the client-facing catch-up API on the core's public mux:
//
//	GET /difference?pts=N                    proto.DifferenceResult (429 + Retry-After when limited)
//	GET /history?conv_id=C&before=S&limit=L  proto.HistoryResult
//
// Both only read Postgres (and the receipt cursors), so any core serves them.
type DifferenceHandler struct {
	cfg     DifferenceConfig
	limiter *userLimiter
}

// NewDifference builds the handler.
func NewDifference(cfg DifferenceConfig) *DifferenceHandler {
	if cfg.Rate <= 0 {
		cfg.Rate = DifferenceRate
	}
	if cfg.Burst <= 0 {
		cfg.Burst = DifferenceBurst
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &DifferenceHandler{cfg: cfg, limiter: newUserLimiter(cfg.Rate, float64(cfg.Burst), cfg.Now)}
}

// Handler routes the two endpoints.
func (h *DifferenceHandler) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /difference", h.handleDifference)
	mux.HandleFunc("GET /history", h.handleHistory)
	return withTrace(mux)
}

// caller reads who is asking, or writes the refusal: like the media handler, no identity is a
// bad request and a missing or bad token (with a secret) is 401 "forbidden".
func (h *DifferenceHandler) caller(w http.ResponseWriter, r *http.Request) (identitydom.Caller, bool) {
	user, device, err := auth.Caller(h.cfg.AuthSecret, r)
	switch {
	case errors.Is(err, auth.ErrNoIdentity):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
	case err != nil:
		writeErr(w, http.StatusUnauthorized, proto.CodeForbidden, "")
	}
	return identitydom.Caller{User: user, Device: device}, err == nil
}

// handleDifference answers getDifference. A call marked X-Difference-Continue: 1 follows a page
// that said more=true: it is the same catch-up loop, so it is not limited (F5).
func (h *DifferenceHandler) handleDifference(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	pts, err := strconv.ParseInt(r.URL.Query().Get("pts"), 10, 64)
	if err != nil || pts < 0 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	if r.Header.Get(proto.HeaderDifferenceContinue) != "1" {
		if ok, wait := h.limiter.take(c.User); !ok {
			secs := max(1, int64(math.Ceil(wait.Seconds())))
			w.Header().Set("Retry-After", strconv.FormatInt(secs, 10))
			httpx.WriteErr(w, http.StatusTooManyRequests, proto.ErrorMsg{Code: proto.CodeRateLimited, RetryAfterMs: secs * 1000})
			return
		}
	}
	d, err := h.cfg.Service.Difference(r.Context(), c, pts)
	if err != nil {
		writeQueryErr(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, DifferenceToContract(d))
}

// handleHistory answers one history page. before and limit are optional (0: newest, 50).
func (h *DifferenceHandler) handleHistory(w http.ResponseWriter, r *http.Request) {
	c, ok := h.caller(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	conv, err1 := strconv.ParseInt(q.Get("conv_id"), 10, 64)
	before, err2 := optInt(q.Get("before"))
	limit, err3 := optInt(q.Get("limit"))
	if err1 != nil || err2 != nil || err3 != nil || conv <= 0 || before < 0 || limit < 0 || limit > math.MaxInt32 {
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
		return
	}
	res, err := h.cfg.Service.History(r.Context(), c, conv, before, int(limit))
	if err != nil {
		writeQueryErr(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, HistoryToContract(res))
}

// optInt parses an optional query integer: empty is 0.
func optInt(s string) (int64, error) {
	if s == "" {
		return 0, nil
	}
	return strconv.ParseInt(s, 10, 64)
}

// writeQueryErr maps a getDifference / history failure: not a member 403, bad request 400,
// anything else 503 retry.
func writeQueryErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, appchat.ErrForbidden):
		writeErr(w, http.StatusForbidden, proto.CodeForbidden, "")
	case errors.Is(err, appchat.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, proto.CodeBadRequest, "")
	default:
		writeErr(w, http.StatusServiceUnavailable, proto.CodeRetry, "")
	}
}

// UpdateToContract maps one update to its wire shape.
func UpdateToContract(u chat.Update) proto.Update {
	out := proto.Update{Pts: u.Pts, PtsCount: u.PtsCount, Kind: u.Kind, ConvID: u.ConvID, ServerID: u.ServerID}
	if u.Message != nil {
		m := MessageToContract(*u.Message)
		out.Message = &m
	}
	if u.Conv != nil {
		out.Conv = &proto.ConvInfo{ConvID: u.Conv.ConvID, Kind: u.Conv.Kind, Title: u.Conv.Title, Members: u.Conv.Members}
	}
	if u.Read != nil {
		out.Read = &proto.ReadInfo{UpTo: u.Read.UpTo, ReadAt: u.Read.ReadAt}
	}
	if u.React != nil {
		out.React = ReactUpdateToContract(*u.React)
	}
	if u.ReactRead != nil {
		out.ReactRead = &proto.ReactReadInfo{ServerID: u.ReactRead.ServerID, Rev: u.ReactRead.Rev}
	}
	return out
}

// UpdateSize is one update's encoded size in a page (plus the comma between array elements):
// what the getDifference byte cap counts (F5, 512 KB).
func UpdateSize(u chat.Update) int {
	b, err := json.Marshal(UpdateToContract(u))
	if err != nil {
		return math.MaxInt32
	}
	return len(b) + 1
}

// ReceiptSize is one receipt's encoded size in a page (plus the comma): receipts count toward
// the getDifference byte cap too.
func ReceiptSize(r chat.ReceiptState) int {
	b, err := json.Marshal(proto.ReceiptMsg{ConvID: r.ConvID, User: r.User, DeliveredID: r.DeliveredID, ReadID: r.ReadID, ReadAt: r.ReadAt})
	if err != nil {
		return math.MaxInt32
	}
	return len(b) + 1
}

// DifferenceToContract maps a getDifference answer. Updates is never null on the wire.
func DifferenceToContract(d chat.Difference) proto.DifferenceResult {
	out := proto.DifferenceResult{Updates: make([]proto.Update, len(d.Updates)), Pts: d.Pts, More: d.More,
		Receipts: receiptsToContract(d.Receipts)}
	for i, u := range d.Updates {
		out.Updates[i] = UpdateToContract(u)
	}
	if d.TooFar != nil {
		tf := &proto.TooFar{Pts: d.TooFar.Pts, Convs: make([]proto.ConvHead, len(d.TooFar.Convs))}
		for i, h := range d.TooFar.Convs {
			tf.Convs[i] = proto.ConvHead{ConvID: h.ConvID, LastServerID: h.LastServerID, ReadID: h.ReadID, LastTS: h.LastTS}
		}
		out.TooFar = tf
	}
	return out
}

// HistoryToContract maps a history page. Messages is never null on the wire.
func HistoryToContract(h chat.History) proto.HistoryResult {
	out := proto.HistoryResult{ConvID: h.ConvID, Messages: make([]proto.Message, len(h.Messages)), Receipts: receiptsToContract(h.Receipts)}
	for i, m := range h.Messages {
		out.Messages[i] = MessageToContract(m)
	}
	return out
}

func receiptsToContract(in []chat.ReceiptState) []proto.ReceiptMsg {
	if len(in) == 0 {
		return nil
	}
	out := make([]proto.ReceiptMsg, len(in))
	for i, r := range in {
		out[i] = proto.ReceiptMsg{ConvID: r.ConvID, User: r.User, DeliveredID: r.DeliveredID, ReadID: r.ReadID, ReadAt: r.ReadAt}
	}
	return out
}

// userLimiter is a token bucket per user, in memory on each core: the same arithmetic as the CS's
// per-session SEND bucket (cs/application/session.Bucket), keyed by user and locked, because many
// handlers share it. A user's limit is per core; the clients' HTTP calls round-robin across cores,
// so the effective limit is a few times higher, which is fine for a guard against a looping client.
type userLimiter struct {
	mu          sync.Mutex
	rate, burst float64
	now         func() time.Time
	buckets     map[string]*userBucket
	lastSweep   time.Time
}

type userBucket struct {
	tokens float64
	last   time.Time
}

// Once the map holds limiterSweepAt buckets, full (idle) ones are dropped, at most once per
// limiterSweepEvery so a busy map isn't walked on every call: a full bucket is the same as no
// bucket, so dropping it loses nothing.
const (
	limiterSweepAt    = 10000
	limiterSweepEvery = time.Minute
)

func newUserLimiter(rate, burst float64, now func() time.Time) *userLimiter {
	return &userLimiter{rate: rate, burst: burst, now: now, buckets: map[string]*userBucket{}, lastSweep: now()}
}

// take spends one of user's tokens, or reports how long until one is there.
func (l *userLimiter) take(user string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if len(l.buckets) >= limiterSweepAt && now.Sub(l.lastSweep) >= limiterSweepEvery {
		l.lastSweep = now
		for u, b := range l.buckets {
			if b.tokens+now.Sub(b.last).Seconds()*l.rate >= l.burst {
				delete(l.buckets, u)
			}
		}
	}
	b, ok := l.buckets[user]
	if !ok {
		b = &userBucket{tokens: l.burst, last: now}
		l.buckets[user] = b
	}
	b.tokens = min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
}
