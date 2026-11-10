package directory

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
)

var secret = []byte("directory-test-secret-of-sufficient-length")

type env struct {
	t   *testing.T
	st  *postgres.Pool
	h   http.Handler
	tag string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return &env{t: t, st: st, h: New(Config{Store: st, Secret: secret}), tag: fmt.Sprintf("q%dz", time.Now().UnixNano()%1_000_000_000)}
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
		} `json:"conversations"`
	}
	list := decodeJSON[listOut](t, e.call("GET", "/conversations", "", cy), 200)
	for _, c := range list.Conversations {
		if c.ConvID == g.ConvID {
			if c.Title == nil || *c.Title != "Weekend hike" || c.MemberCount != 3 || c.Peer != nil {
				t.Fatalf("listed = %+v", c)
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
