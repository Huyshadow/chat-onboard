package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/huydang/backend/internal/testenv"
)

// word returns a token no other test's accounts contain. Accounts, conversations and memberships
// survive between tests (the reset clears messages, not people), so a search or a count is only
// meaningful over names this test made.
func word(t *testing.T) string {
	t.Helper()
	return testenv.Tag()
}

// account makes one that can log in, and returns its account name.
func account(t *testing.T, st fixture, login, display string) string {
	t.Helper()
	must(t, st.CreateUser(context.Background(), login, display, "hash"))
	return login
}

func ids(hits []UserHit) []string {
	out := make([]string, len(hits))
	for i, h := range hits {
		out[i] = h.ID
	}
	return out
}

func TestSearchUsersRanksExactThenPrefixThenWordThenSubstring(t *testing.T) {
	st := open(t)
	w := word(t)
	// Matches for w: a display name that is exactly it, an account that starts with it, a display name with
	// a word that starts with it, and a substring. "Mia Lenz"-like partial overlaps are not offered.
	me := account(t, st, "me"+w, "Me Myself")
	account(t, st, "a"+w, "Alena")            // w only inside the account name: substring
	account(t, st, "ana"+w, "Ana "+w+"son")   // a word of the display name starts with w
	account(t, st, w+"art", "Start")          // the account starts with w
	account(t, st, "exact"+w, w)              // the display name is exactly w
	account(t, st, "mia"+w[1:], "Mia "+w[:4]) // only part of w: not a match
	hits, total, err := st.SearchUsers(context.Background(), me, w, 10)
	must(t, err)
	want := []string{"exact" + w, w + "art", "ana" + w, "a" + w}
	if got := ids(hits); fmt.Sprint(got) != fmt.Sprint(want) || total != 4 {
		t.Fatalf("hits = %v total %d, want %v 4", got, total, want)
	}
}

func TestSearchUsersCapsAndCountsEverything(t *testing.T) {
	st := open(t)
	w := word(t)
	me := account(t, st, "me"+w, "Me")
	for i := 0; i < MaxSearchHits+5; i++ {
		account(t, st, fmt.Sprintf("%s%02d", w, i), fmt.Sprintf("Sam %s %02d", w, i))
	}
	hits, total, err := st.SearchUsers(context.Background(), me, w, 5)
	must(t, err)
	if len(hits) != 5 || total != MaxSearchHits+5 {
		t.Fatalf("got %d hits of %d, want 5 of %d", len(hits), total, MaxSearchHits+5)
	}
	if hits[0].ID != w+"00" {
		t.Fatalf("first = %q, want %s00 (ties break by name)", hits[0].ID, w)
	}
	hits, _, err = st.SearchUsers(context.Background(), me, w, 500)
	must(t, err)
	if len(hits) != MaxSearchHits {
		t.Fatalf("an oversized limit returned %d hits, want the cap %d", len(hits), MaxSearchHits)
	}
}

func TestSearchUsersLeavesOutSelfDisabledAndAccountsThatCannotLogIn(t *testing.T) {
	st := open(t)
	w := word(t)
	me := account(t, st, w+"me", "Me")
	account(t, st, w+"on", "On")
	off := account(t, st, w+"off", "Off")
	_, err := st.pgx.Exec(context.Background(), `UPDATE users SET disabled_at = now() WHERE user_id = $1`, off)
	must(t, err)
	// An auto-registered user (a sender that never signed up) has no login and is not offered.
	_, err = st.pgx.Exec(context.Background(), `INSERT INTO users (user_id, display_name) VALUES ($1, 'Auto')`, w+"auto")
	must(t, err)
	hits, total, err := st.SearchUsers(context.Background(), me, w, 10)
	must(t, err)
	if got := ids(hits); fmt.Sprint(got) != fmt.Sprint([]string{w + "on"}) || total != 1 {
		t.Fatalf("hits = %v total %d, want only %son", got, total, w)
	}
}

func TestSearchUsersTreatsLikeCharactersAsText(t *testing.T) {
	st := open(t)
	w := word(t)
	me := account(t, st, "me"+w, "Me")
	account(t, st, w+"ab", "Ab")
	account(t, st, w+"a_b", "A B")
	hits, _, err := st.SearchUsers(context.Background(), me, w+"a_", 10)
	must(t, err)
	if got := ids(hits); fmt.Sprint(got) != fmt.Sprint([]string{w + "a_b"}) {
		t.Fatalf("hits = %v, want only %sa_b: _ is not a wildcard", got, w)
	}
	hits, _, err = st.SearchUsers(context.Background(), me, w+"%", 10)
	must(t, err)
	if len(hits) != 0 {
		t.Fatalf("a %% after the token matched %v, want nothing", ids(hits))
	}
}

func TestCreateDirectConversationIsOnePerPair(t *testing.T) {
	st := open(t)
	w := word(t)
	alice, bob := account(t, st, "alice"+w, "Alice"), account(t, st, "bob"+w, "Bob")
	ctx := context.Background()
	first, err := st.CreateConversation(ctx, NewConversation{Creator: alice, Kind: "direct", Members: []string{bob}})
	must(t, err)
	if !first.Created || first.Kind != "direct" || first.ConvID == 0 {
		t.Fatalf("first = %+v, want a new direct conversation", first)
	}
	again, err := st.CreateConversation(ctx, NewConversation{Creator: alice, Kind: "direct", Members: []string{bob}})
	must(t, err)
	reverse, err := st.CreateConversation(ctx, NewConversation{Creator: bob, Kind: "direct", Members: []string{alice}})
	must(t, err)
	if again.Created || reverse.Created || again.ConvID != first.ConvID || reverse.ConvID != first.ConvID {
		t.Fatalf("again %+v reverse %+v, want the existing %d", again, reverse, first.ConvID)
	}
}

func TestCreateDirectConversationOpensTheSeededChatOfAPair(t *testing.T) {
	st := open(t)
	// conv 1 is the seeded alice/bob chat: giving them accounts must find it, not make a second one.
	// (Another test may have given them accounts already; either way the accounts exist now.)
	for _, who := range []string{"alice", "bob"} {
		if err := st.CreateUser(context.Background(), who, who, "hash"); err != nil && !errors.Is(err, ErrUserExists) {
			t.Fatal(err)
		}
	}
	got, err := st.CreateConversation(context.Background(), NewConversation{Creator: "bob", Kind: "direct", Members: []string{"alice"}})
	must(t, err)
	if got.Created || got.ConvID != 1 {
		t.Fatalf("got %+v, want the seeded conversation 1", got)
	}
}

func TestCreateDirectConversationRacesToOne(t *testing.T) {
	st := open(t)
	w := word(t)
	ann, ben := account(t, st, "ann"+w, "Ann"), account(t, st, "ben"+w, "Ben")
	var wg sync.WaitGroup
	results := make([]CreatedConversation, 8)
	for i := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			who, other := ann, ben
			if i%2 == 1 {
				who, other = other, who
			}
			r, err := st.CreateConversation(context.Background(), NewConversation{Creator: who, Kind: "direct", Members: []string{other}})
			if err != nil {
				t.Error(err)
			}
			results[i] = r
		}()
	}
	wg.Wait()
	created := 0
	for _, r := range results {
		if r.ConvID != results[0].ConvID {
			t.Fatalf("results %+v name more than one conversation", results)
		}
		if r.Created {
			created++
		}
	}
	if created != 1 {
		t.Fatalf("%d of the 8 calls created it, want exactly 1", created)
	}
}

func TestCreateGroupConversation(t *testing.T) {
	st := open(t)
	w := word(t)
	ann, ben, cy := account(t, st, "ann"+w, "Ann"), account(t, st, "ben"+w, "Ben"), account(t, st, "cy"+w, "Cy")
	ctx := context.Background()
	got, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "  Weekend hike ", Members: []string{ben, cy, ben, ann}})
	must(t, err)
	if !got.Created || got.Kind != "group" || got.Title != "Weekend hike" {
		t.Fatalf("got %+v, want a new group titled %q", got, "Weekend hike")
	}
	members, err := st.Members(ctx, got.ConvID)
	must(t, err)
	if len(members) != 3 {
		t.Fatalf("members = %v, want ann, ben, cy once each", members)
	}
	var role string
	must(t, st.pgx.QueryRow(ctx, `SELECT role FROM conv_members WHERE conv_id = $1 AND user_id = $2`, got.ConvID, ann).Scan(&role))
	if role != "owner" {
		t.Fatalf("creator's role = %q, want owner", role)
	}
	// Two groups with the same people are two groups: only a direct chat is one per pair.
	other, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "Again", Members: []string{ben, cy}})
	must(t, err)
	if !other.Created || other.ConvID == got.ConvID {
		t.Fatalf("second group = %+v, want its own conversation", other)
	}
}

func TestCreateConversationRefusesWhatCannotBeBuilt(t *testing.T) {
	st := open(t)
	w := word(t)
	ann, ben, cy, dee := account(t, st, "ann"+w, "Ann"), account(t, st, "ben"+w, "Ben"), account(t, st, "cy"+w, "Cy"), account(t, st, "dee"+w, "Dee")
	ctx := context.Background()
	_, err := st.pgx.Exec(ctx, `UPDATE users SET disabled_at = now() WHERE user_id = $1`, dee)
	must(t, err)
	cases := map[string]struct {
		n    NewConversation
		want error
	}{
		"a direct chat with oneself":            {NewConversation{Creator: ann, Kind: "direct", Members: []string{ann}}, ErrBadMembers},
		"a direct chat with two people":         {NewConversation{Creator: ann, Kind: "direct", Members: []string{ben, cy}}, ErrBadMembers},
		"a group of two":                        {NewConversation{Creator: ann, Kind: "group", Title: "x", Members: []string{ben}}, ErrBadMembers},
		"a group without a title":               {NewConversation{Creator: ann, Kind: "group", Title: "  ", Members: []string{ben, cy}}, ErrBadTitle},
		"a group with a title that is too long": {NewConversation{Creator: ann, Kind: "group", Title: strings.Repeat("x", MaxTitleRunes+1), Members: []string{ben, cy}}, ErrBadTitle},
		"a title with a control character":      {NewConversation{Creator: ann, Kind: "group", Title: "a\nb", Members: []string{ben, cy}}, ErrBadTitle},
		"a member that does not exist":          {NewConversation{Creator: ann, Kind: "direct", Members: []string{"ghost" + w}}, ErrUnknownMember},
		"a member that is disabled":             {NewConversation{Creator: ann, Kind: "group", Title: "x", Members: []string{ben, dee}}, ErrUnknownMember},
		"a kind that does not exist":            {NewConversation{Creator: ann, Kind: "channel", Members: []string{ben}}, ErrBadMembers},
		"a group over the size limit":           {NewConversation{Creator: ann, Kind: "group", Title: "x", Members: manyNames(MaxNewGroupMembers + 1)}, ErrBadMembers},
	}
	var before int
	must(t, st.pgx.QueryRow(ctx, `SELECT count(*) FROM conversations`).Scan(&before))
	for name, c := range cases {
		if _, err := st.CreateConversation(ctx, c.n); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", name, err, c.want)
		}
	}
	var after int
	must(t, st.pgx.QueryRow(ctx, `SELECT count(*) FROM conversations`).Scan(&after))
	if after != before {
		t.Fatalf("%d conversations after the refusals, %d before: a refusal must leave nothing behind", after, before)
	}
}

func manyNames(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("user%d", i)
	}
	return out
}

func TestListConversationsNamesDirectChatsAfterThePeer(t *testing.T) {
	st := open(t)
	w := word(t)
	ann, ben, cy := account(t, st, "ann"+w, "Ann A"), account(t, st, "ben"+w, "Ben B"), account(t, st, "cy"+w, "Cy C")
	ctx := context.Background()
	d, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "direct", Members: []string{ben}})
	must(t, err)
	g, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "Trip", Members: []string{ben, cy}})
	must(t, err)

	forAnn, err := st.ListConversations(ctx, ann)
	must(t, err)
	byID := map[int64]ConversationInfo{}
	for _, c := range forAnn {
		byID[c.ConvID] = c
	}
	if c := byID[d.ConvID]; c.Kind != "direct" || c.Title == nil || *c.Title != "Ben B" || c.Peer == nil || *c.Peer != ben || c.MemberCount != 2 {
		t.Fatalf("direct for ann = %+v, want titled after Ben B", c)
	}
	forBen, err := st.ListConversations(ctx, ben)
	must(t, err)
	found := false
	for _, c := range forBen {
		if c.ConvID == d.ConvID {
			found = true
			if c.Title == nil || *c.Title != "Ann A" {
				t.Fatalf("direct for ben = %+v, want titled after Ann A", c)
			}
		}
	}
	if !found {
		t.Fatalf("ben's list %+v lacks the direct chat", forBen)
	}
	if c := byID[g.ConvID]; c.Kind != "group" || c.Title == nil || *c.Title != "Trip" || c.Peer != nil || c.MemberCount != 3 {
		t.Fatalf("group = %+v, want Trip with 3 members and no peer", c)
	}
}

func TestListConversationsLeavesOutOnesTheUserLeft(t *testing.T) {
	st := open(t)
	w := word(t)
	ann, ben, cy := account(t, st, "ann"+w, "Ann"), account(t, st, "ben"+w, "Ben"), account(t, st, "cy"+w, "Cy")
	ctx := context.Background()
	g, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "Trip", Members: []string{ben, cy}})
	must(t, err)
	_, err = st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, g.ConvID, cy)
	must(t, err)
	got, err := st.ListConversations(ctx, cy)
	must(t, err)
	for _, c := range got {
		if c.ConvID == g.ConvID {
			t.Fatalf("cy still lists %+v after leaving", c)
		}
	}
}

func TestListConversationsNamesEveryMemberIncludingOnesWhoLeft(t *testing.T) {
	st := open(t)
	w := word(t)
	ann, ben, cy := account(t, st, "ann"+w, "Ann A"), account(t, st, "ben"+w, "Ben B"), account(t, st, "cy"+w, "Cy C")
	ctx := context.Background()
	g, err := st.CreateConversation(ctx, NewConversation{Creator: ann, Kind: "group", Title: "Trip", Members: []string{ben, cy}})
	must(t, err)
	_, err = st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, g.ConvID, cy)
	must(t, err)
	got, err := st.ListConversations(ctx, ann)
	must(t, err)
	for _, c := range got {
		if c.ConvID != g.ConvID {
			continue
		}
		names := map[string]string{}
		for _, m := range c.Members {
			names[m.ID] = m.DisplayName
		}
		if len(names) != 3 || names[ann] != "Ann A" || names[ben] != "Ben B" || names[cy] != "Cy C" || c.MemberCount != 2 {
			t.Fatalf("group = %+v, want all three named (cy left) and 2 active", c)
		}
		return
	}
	t.Fatalf("ann's list %+v lacks the group", got)
}

func TestSharedActivePeersKeepsOnlyPeopleWhoShareAnActiveConversation(t *testing.T) {
	st := open(t)
	w := word(t)
	me, ann, bob, cy, dee, eve := account(t, st, "me"+w, "Me"), account(t, st, "ann"+w, "Ann"), account(t, st, "bob"+w, "Bob"), account(t, st, "cy"+w, "Cy"), account(t, st, "dee"+w, "Dee"), account(t, st, "eve"+w, "Eve")
	ctx := context.Background()
	_, err := st.CreateConversation(ctx, NewConversation{Creator: me, Kind: "direct", Members: []string{ann}})
	must(t, err)
	g, err := st.CreateConversation(ctx, NewConversation{Creator: me, Kind: "group", Title: "Trip", Members: []string{bob, cy}})
	must(t, err)
	// cy left the group; dee shares a chat with me but is disabled; eve shares nothing.
	_, err = st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, g.ConvID, cy)
	must(t, err)
	_, err = st.CreateConversation(ctx, NewConversation{Creator: me, Kind: "direct", Members: []string{dee}})
	must(t, err)
	_, err = st.DisableUser(ctx, dee)
	must(t, err)
	got, err := st.SharedActivePeers(ctx, me, []string{eve, dee, cy, bob, ann, me, "nobody" + w})
	must(t, err)
	if fmt.Sprint(got) != fmt.Sprint([]string{ann, bob}) {
		t.Fatalf("peers = %v, want [%s %s]: the caller, a stranger, a left member, a disabled account and an unknown name are all dropped", got, ann, bob)
	}
}

func TestSharedActivePeersWithNoCandidatesIsEmpty(t *testing.T) {
	st := open(t)
	got, err := st.SharedActivePeers(context.Background(), "someone", nil)
	must(t, err)
	if len(got) != 0 {
		t.Fatalf("peers = %v, want none", got)
	}
}

func TestSharedActivePeersIsHeldToTheCallersOwnMembership(t *testing.T) {
	st := open(t)
	w := word(t)
	me, ann := account(t, st, "me"+w, "Me"), account(t, st, "ann"+w, "Ann")
	ctx := context.Background()
	c, err := st.CreateConversation(ctx, NewConversation{Creator: me, Kind: "direct", Members: []string{ann}})
	must(t, err)
	_, err = st.pgx.Exec(ctx, `UPDATE conv_members SET left_at = now() WHERE conv_id = $1 AND user_id = $2`, c.ConvID, me)
	must(t, err)
	got, err := st.SharedActivePeers(ctx, me, []string{ann})
	must(t, err)
	if len(got) != 0 {
		t.Fatalf("peers = %v after the caller left", got)
	}
}

// word must never repeat: the users table is not truncated between tests or runs, so a repeated
// token makes CreateUser answer ErrUserExists (the flake this guards). The old word was
// UnixNano()%1e9, and macOS's clock ticks in microseconds, so it had only 1e6 values and
// repeated within a thousand tight calls.
func TestWordNeverRepeats(t *testing.T) {
	seen := make(map[string]bool)
	for i := 0; i < 5000; i++ {
		w := word(t)
		if seen[w] {
			t.Fatalf("word repeated %q after %d calls", w, i)
		}
		seen[w] = true
	}
}
