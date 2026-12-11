package directory

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/presence"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

var secret = []byte("directory-test-secret-of-sufficient-length")

type env struct {
	t   *testing.T
	st  *postgres.Pool
	h   http.Handler
	tag string
	url string
}

func newEnv(t *testing.T) *env { return newEnvWith(t, nil) }

// newEnvWith wires a presence reader; nil leaves the handler without one.
func newEnvWith(t *testing.T, reader PresenceReader) *env {
	t.Helper()
	url := testenv.PGURL(t) // resets the test database, so it is asked for once
	st, err := postgres.Open(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return &env{t: t, st: st, url: url, h: New(Config{Store: st, Secret: secret, Presence: reader}), tag: testenv.Tag()}
}

// exec runs SQL the store has no method for (a member leaving), on its own connection.
func (e *env) exec(sql string, args ...any) {
	e.t.Helper()
	ctx := context.Background()
	c, err := pgx.Connect(ctx, e.url)
	if err != nil {
		e.t.Fatal(err)
	}
	defer c.Close(ctx)
	if _, err := c.Exec(ctx, sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

// account makes an account that can log in, named base+tag so no other test's accounts match.
func (e *env) account(base, display string) string {
	e.t.Helper()
	login := base + e.tag
	if err := e.st.CreateUser(context.Background(), login, display, "hash"); err != nil {
		e.t.Fatal(err)
	}
	return login
}

func token(user string, iat time.Time, ttl time.Duration) string {
	return auth.Mint(secret, auth.Claims{Sub: user, Dev: "pc", Sid: "11111111-1111-4111-8111-111111111111", Iss: auth.Issuer, Aud: auth.Audience, Iat: iat.Unix(), Exp: iat.Add(ttl).Unix()})
}

func (e *env) call(method, path, body, as string) *httptest.ResponseRecorder {
	e.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if as != "" {
		r.Header.Set("Authorization", "Bearer "+token(as, time.Now(), 15*time.Minute))
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func decodeJSON[T any](t *testing.T, w *httptest.ResponseRecorder, status int) T {
	t.Helper()
	if w.Code != status {
		t.Fatalf("status = %d body %s, want %d", w.Code, w.Body, status)
	}
	var v T
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func wantErr(t *testing.T, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if w.Code != status || strings.TrimSpace(w.Body.String()) != fmt.Sprintf(`{"error":%q}`, code) {
		t.Fatalf("got %d %q, want %d {\"error\":%q}", w.Code, w.Body, status, code)
	}
}

type searchOut struct {
	Users []struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	} `json:"users"`
	Total int `json:"total"`
}

func TestEveryRouteNeedsAValidAccessToken(t *testing.T) {
	e := newEnv(t)
	for _, c := range [][2]string{{"GET", "/users/search?q=ab"}, {"GET", "/conversations"}, {"POST", "/conversations"}} {
		wantErr(t, e.call(c[0], c[1], `{}`, ""), http.StatusUnauthorized, "session_ended")
	}
	r := httptest.NewRequest("GET", "/conversations", nil)
	r.Header.Set("Authorization", "Bearer "+token("alice", time.Now().Add(-time.Hour), 15*time.Minute))
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	wantErr(t, w, http.StatusUnauthorized, "session_ended")
}

func TestSearchReturnsRankedHitsAndTheTotal(t *testing.T) {
	e := newEnv(t)
	me := e.account("me", "Me")
	for i := 0; i < 8; i++ {
		e.account(fmt.Sprintf("pal%d", i), fmt.Sprintf("Pal %d", i))
	}
	out := decodeJSON[searchOut](t, e.call("GET", "/users/search?q="+e.tag+"&limit=3", "", me), 200)
	if len(out.Users) != 3 || out.Total != 8+0 {
		t.Fatalf("got %d users of %d, want 3 of 8", len(out.Users), out.Total)
	}
	// Without a limit the page is 5: the typeahead never grows into a list.
	out = decodeJSON[searchOut](t, e.call("GET", "/users/search?q="+e.tag, "", me), 200)
	if len(out.Users) != 5 || out.Total != 8 {
		t.Fatalf("got %d users of %d, want 5 of 8", len(out.Users), out.Total)
	}
	if out.Users[0].DisplayName == "" || out.Users[0].ID == "" {
		t.Fatalf("hit = %+v, want id and display_name", out.Users[0])
	}
}

func TestSearchRefusesAQueryTooShortToBeAName(t *testing.T) {
	e := newEnv(t)
	me := e.account("me", "Me")
	for _, q := range []string{"", "a", "%20%20a"} {
		wantErr(t, e.call("GET", "/users/search?q="+q, "", me), http.StatusBadRequest, "bad_request")
	}
	wantErr(t, e.call("GET", "/users/search?q=ab&limit=abc", "", me), http.StatusBadRequest, "bad_request")
}

type created struct {
	ConvID  int64  `json:"conv_id"`
	Kind    string `json:"kind"`
	Title   string `json:"title"`
	Created bool   `json:"created"`
}

func TestCreateDirectConversationAnswers201Then200(t *testing.T) {
	e := newEnv(t)
	ann, ben := e.account("ann", "Ann"), e.account("ben", "Ben")
	body := fmt.Sprintf(`{"kind":"direct","members":[%q]}`, ben)
	first := decodeJSON[created](t, e.call("POST", "/conversations", body, ann), http.StatusCreated)
	if !first.Created || first.Kind != "direct" || first.ConvID == 0 {
		t.Fatalf("first = %+v", first)
	}
	again := decodeJSON[created](t, e.call("POST", "/conversations", fmt.Sprintf(`{"kind":"direct","members":[%q]}`, ann), ben), http.StatusOK)
	if again.Created || again.ConvID != first.ConvID {
		t.Fatalf("again = %+v, want the existing %d with created false", again, first.ConvID)
	}
}

func TestCreateGroupConversationAndListIt(t *testing.T) {
	e := newEnv(t)
	ann, ben, cy := e.account("ann", "Ann"), e.account("ben", "Ben"), e.account("cy", "Cy")
	body := fmt.Sprintf(`{"kind":"group","title":"Weekend hike","members":[%q,%q]}`, ben, cy)
	g := decodeJSON[created](t, e.call("POST", "/conversations", body, ann), http.StatusCreated)
	if g.Title != "Weekend hike" || g.Kind != "group" {
		t.Fatalf("group = %+v", g)
	}
	type listOut struct {
		Conversations []struct {
			ConvID      int64   `json:"conv_id"`
			Kind        string  `json:"kind"`
			Title       *string `json:"title"`
			Peer        *string `json:"peer"`
			MemberCount int     `json:"member_count"`
			Members     []struct {
				ID          string `json:"id"`
				DisplayName string `json:"display_name"`
			} `json:"members"`
		} `json:"conversations"`
	}
	list := decodeJSON[listOut](t, e.call("GET", "/conversations", "", cy), 200)
	for _, c := range list.Conversations {
		if c.ConvID == g.ConvID {
			if c.Title == nil || *c.Title != "Weekend hike" || c.MemberCount != 3 || c.Peer != nil || len(c.Members) != 3 {
				t.Fatalf("listed = %+v", c)
			}
			for _, m := range c.Members {
				if want := map[string]string{ann: "Ann", ben: "Ben", cy: "Cy"}[m.ID]; m.DisplayName != want {
					t.Fatalf("member %+v, want named %q", m, want)
				}
			}
			return
		}
	}
	t.Fatalf("cy's list %+v lacks the group", list)
}

func TestCreateConversationRefusals(t *testing.T) {
	e := newEnv(t)
	ann, ben := e.account("ann", "Ann"), e.account("ben", "Ben")
	cases := []struct {
		name, body string
		status     int
		code       string
	}{
		{"not json", `nope`, 400, "bad_request"},
		{"a group of two", fmt.Sprintf(`{"kind":"group","title":"x","members":[%q]}`, ben), 400, "bad_request"},
		{"a group without a title", fmt.Sprintf(`{"kind":"group","members":[%q,%q]}`, ben, ben+"x"), 400, "bad_request"},
		{"an unknown kind", fmt.Sprintf(`{"kind":"channel","members":[%q]}`, ben), 400, "bad_request"},
		{"someone who does not exist", `{"kind":"direct","members":["ghost-` + e.tag + `"]}`, 404, "unknown_member"},
		{"oneself", fmt.Sprintf(`{"kind":"direct","members":[%q]}`, ann), 400, "bad_request"},
	}
	for _, c := range cases {
		wantErr(t, e.call("POST", "/conversations", c.body, ann), c.status, c.code)
	}
	// A body past the cap is refused before it is read in full.
	big := `{"kind":"group","title":"x","members":["` + strings.Repeat("a", 64<<10) + `"]}`
	wantErr(t, e.call("POST", "/conversations", big, ann), http.StatusBadRequest, "bad_request")
}

func TestOtherMethodsAre405(t *testing.T) {
	e := newEnv(t)
	me := e.account("me", "Me")
	if w := e.call("DELETE", "/conversations", "", me); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("DELETE = %d, want 405", w.Code)
	}
}

// stubPresence answers Lookup from a map and records who it was asked about.
type stubPresence struct {
	sessions map[string][]presence.Session
	err      error
	asked    []string
}

func (s *stubPresence) Lookup(_ context.Context, user string) ([]presence.Session, error) {
	s.asked = append(s.asked, user)
	return s.sessions[user], s.err
}

func (s *stubPresence) connect(user string) {
	if s.sessions == nil {
		s.sessions = map[string][]presence.Session{}
	}
	s.sessions[user] = []presence.Session{{Device: "pc", Node: "cs-1"}}
}

type presenceOut struct {
	Online []string `json:"online"`
}

// chat makes a direct chat of two accounts.
func (e *env) chat(a, b string) int64 {
	e.t.Helper()
	got, err := e.st.CreateConversation(context.Background(), postgres.NewConversation{Creator: a, Kind: "direct", Members: []string{b}})
	if err != nil {
		e.t.Fatal(err)
	}
	return got.ConvID
}

func TestPresenceReportsAPeerWhoSharesAConversationAndHasASession(t *testing.T) {
	sp := &stubPresence{}
	e := newEnvWith(t, sp)
	me, bob := e.account("me", "Me"), e.account("bob", "Bob")
	e.chat(me, bob)
	sp.connect(bob)
	out := decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+bob, "", me), 200)
	if fmt.Sprint(out.Online) != fmt.Sprint([]string{bob}) {
		t.Fatalf("online = %v, want [%s]", out.Online, bob)
	}
}

func TestPresenceDoesNotReportAPeerWithNoSession(t *testing.T) {
	e := newEnvWith(t, &stubPresence{})
	me, bob := e.account("me", "Me"), e.account("bob", "Bob")
	e.chat(me, bob)
	body := e.call("GET", "/presence?users="+bob, "", me)
	if got := strings.TrimSpace(body.Body.String()); got != `{"online":[]}` {
		t.Fatalf("body = %s, want {\"online\":[]} (an empty list, not null)", got)
	}
}

func TestPresenceDoesNotReportAStranger(t *testing.T) {
	sp := &stubPresence{}
	e := newEnvWith(t, sp)
	me, stranger := e.account("me", "Me"), e.account("str", "Stranger")
	sp.connect(stranger)
	out := decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+stranger, "", me), 200)
	if len(out.Online) != 0 || len(sp.asked) != 0 {
		t.Fatalf("online = %v, asked = %v: a stranger must look the same as an offline user and never be looked up", out.Online, sp.asked)
	}
}

func TestPresenceDoesNotReportAMemberWhoLeft(t *testing.T) {
	sp := &stubPresence{}
	e := newEnvWith(t, sp)
	me, bob := e.account("me", "Me"), e.account("bob", "Bob")
	conv := e.chat(me, bob)
	sp.connect(bob)
	e.exec(`UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, conv, bob)
	if out := decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+bob, "", me), 200); len(out.Online) != 0 {
		t.Fatalf("online = %v after bob left", out.Online)
	}
	// The caller leaving ends it from the other side too: they no longer share an active conversation.
	conv2 := e.chat(me, e.account("cy", "Cy"))
	cy := "cy" + e.tag
	sp.connect(cy)
	e.exec(`UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, conv2, me)
	if out := decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+cy, "", me), 200); len(out.Online) != 0 {
		t.Fatalf("online = %v after the caller left", out.Online)
	}
}

func TestPresenceDoesNotReportADisabledPeerWithALingeringSession(t *testing.T) {
	sp := &stubPresence{}
	e := newEnvWith(t, sp)
	me, bob := e.account("me", "Me"), e.account("bob", "Bob")
	e.chat(me, bob)
	sp.connect(bob)
	if _, err := e.st.DisableUser(context.Background(), bob); err != nil {
		t.Fatal(err)
	}
	if out := decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+bob, "", me), 200); len(out.Online) != 0 {
		t.Fatalf("online = %v for a disabled account", out.Online)
	}
}

func TestPresenceIgnoresTheCallerAndDuplicatesAndSorts(t *testing.T) {
	sp := &stubPresence{}
	e := newEnvWith(t, sp)
	me, ann, bob := e.account("me", "Me"), e.account("ann", "Ann"), e.account("bob", "Bob")
	e.chat(me, ann)
	e.chat(me, bob)
	sp.connect(me)
	sp.connect(ann)
	sp.connect(bob)
	q := strings.Join([]string{bob, " " + ann + " ", me, bob, "", ann, ",", bob}, ",")
	out := decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+neturl.QueryEscape(q), "", me), 200)
	if fmt.Sprint(out.Online) != fmt.Sprint([]string{ann, bob}) {
		t.Fatalf("online = %v, want [%s %s] sorted, without the caller", out.Online, ann, bob)
	}
	for _, u := range sp.asked {
		if u == me {
			t.Fatal("the caller was looked up")
		}
	}
	if len(sp.asked) != 2 {
		t.Fatalf("asked = %v, want one lookup per distinct peer", sp.asked)
	}
}

func TestPresenceAccepts100DistinctNamesAnd101Is400(t *testing.T) {
	e := newEnvWith(t, &stubPresence{})
	me := e.account("me", "Me")
	names := func(n int) string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf("nobody%d", i)
		}
		return strings.Join(out, ",")
	}
	decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+names(100), "", me), 200)
	wantErr(t, e.call("GET", "/presence?users="+names(101), "", me), http.StatusBadRequest, "bad_request")
	// Repeats and the caller do not count toward the 100.
	decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+names(100)+","+names(100)+","+me, "", me), 200)
}

func TestPresenceRefusesANameOver64Characters(t *testing.T) {
	e := newEnvWith(t, &stubPresence{})
	me := e.account("me", "Me")
	wantErr(t, e.call("GET", "/presence?users="+strings.Repeat("x", 65), "", me), http.StatusBadRequest, "bad_request")
	decodeJSON[presenceOut](t, e.call("GET", "/presence?users="+strings.Repeat("x", 64), "", me), 200)
}

func TestPresenceWithNoNamesIsAnEmptyList(t *testing.T) {
	e := newEnvWith(t, &stubPresence{})
	me := e.account("me", "Me")
	for _, path := range []string{"/presence", "/presence?users=", "/presence?users=,%20,"} {
		if got := strings.TrimSpace(e.call("GET", path, "", me).Body.String()); got != `{"online":[]}` {
			t.Fatalf("%s = %s, want {\"online\":[]}", path, got)
		}
	}
}

func TestPresenceLookupErrorIs500AndNotAnEmptyAnswer(t *testing.T) {
	sp := &stubPresence{err: fmt.Errorf("redis down")}
	e := newEnvWith(t, sp)
	me, bob := e.account("me", "Me"), e.account("bob", "Bob")
	e.chat(me, bob)
	wantErr(t, e.call("GET", "/presence?users="+bob, "", me), http.StatusInternalServerError, "internal")
}

func TestPresenceNeedsAToken(t *testing.T) {
	e := newEnvWith(t, &stubPresence{})
	wantErr(t, e.call("GET", "/presence?users=ab", "", ""), http.StatusUnauthorized, "session_ended")
}

func TestPresenceWithoutAReaderIs503(t *testing.T) {
	e := newEnv(t)
	me := e.account("me", "Me")
	wantErr(t, e.call("GET", "/presence?users=ab", "", me), http.StatusServiceUnavailable, "unavailable")
}

func TestPresenceIsGetOnly(t *testing.T) {
	e := newEnvWith(t, &stubPresence{})
	me := e.account("me", "Me")
	if w := e.call("POST", "/presence?users=ab", "{}", me); w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /presence = %d, want 405", w.Code)
	}
}
