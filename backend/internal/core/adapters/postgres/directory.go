package postgres

import (
	"context"
	"errors"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// Directory limits (spec: create conversation). The search is a typeahead, never a user list: the
// caller names a few characters and gets a handful of ranked hits plus how many matched.
const (
	// MaxSearchHits caps one search page; the client shows "Top 5 of 38".
	MaxSearchHits = 20
	// MaxNewGroupMembers caps the people (besides the creator) a new group starts with: the whole
	// group is at most chat.MaxGroupMembers (50, spec §8.13), which the conv_members trigger also
	// enforces for everything added later.
	MaxNewGroupMembers = chat.MaxGroupMembers - 1
	// MaxTitleRunes is the longest group title.
	MaxTitleRunes = 64
	// maxListed bounds one user's conversation list.
	maxListed = 500
	// idAttempts is how often a new conversation id is drawn again when it collides with one a test
	// or a backfill inserted by hand above the sequence.
	idAttempts = 5
)

// Refusals of CreateConversation. They name what the caller sent, never who exists.
var (
	ErrBadMembers    = errors.New("store: conversation needs a different set of members")
	ErrBadTitle      = errors.New("store: conversation title is empty, too long or has control characters")
	ErrUnknownMember = errors.New("store: a member is not an account that can be chatted with")
)

// UserHit is one search result: the account name and what to show for it.
type UserHit struct{ ID, DisplayName string }

// likeEscape turns text into a LIKE pattern that matches it literally.
func likeEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// SearchUsers finds accounts by account name or display name, best match first, and how many
// matched in all. Rank: the whole name (0), the start of the account or display name (1), the start
// of a word in the display name (2), anywhere in either (3); ties go by display name, then account.
//
// Only accounts that can log in and are not disabled are offered, and never the caller: an
// auto-registered sender has no login, and "chat with yourself" is not a conversation. The pattern
// is escaped, so "%" and "_" are text.
func (p *Pool) SearchUsers(ctx context.Context, self, query string, limit int) ([]UserHit, int, error) {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return nil, 0, nil
	}
	limit = min(max(limit, 1), MaxSearchHits)
	pat := likeEscape(q)
	rows, err := p.pgx.Query(ctx, `
		SELECT user_id, display_name, count(*) OVER ()
		FROM users
		WHERE user_id <> $1 AND disabled_at IS NULL AND login_name_norm IS NOT NULL
		  AND (login_name_norm LIKE '%' || $3 || '%' ESCAPE '\'
		       OR lower(display_name) LIKE '%' || $3 || '%' ESCAPE '\')
		ORDER BY CASE
		           WHEN login_name_norm = $2 OR lower(display_name) = $2 THEN 0
		           WHEN login_name_norm LIKE $3 || '%' ESCAPE '\'
		             OR lower(display_name) LIKE $3 || '%' ESCAPE '\' THEN 1
		           WHEN lower(display_name) LIKE '% ' || $3 || '%' ESCAPE '\' THEN 2
		           ELSE 3 END,
		         display_name, user_id
		LIMIT $4`, self, q, pat, limit)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var hits []UserHit
	total := 0
	for rows.Next() {
		var h UserHit
		if err := rows.Scan(&h.ID, &h.DisplayName, &total); err != nil {
			return nil, 0, err
		}
		hits = append(hits, h)
	}
	return hits, total, rows.Err()
}

// NewConversation is a request to start a conversation. Members are the other people; the creator is
// added, and repeats and the creator's own name in the list are ignored.
type NewConversation struct {
	Creator, Kind, Title string
	Members              []string
}

// CreatedConversation is the outcome. Created is false when a direct chat of the pair already
// existed and was returned instead.
type CreatedConversation struct {
	ConvID  int64
	Kind    string
	Title   string
	Created bool
	// Pts is each member's 'conv' update (v1, spec §10 G1); empty when an existing direct chat was opened.
	Pts map[string]chat.UserPts
}

func validTitle(t string) bool {
	n := utf8.RuneCountInString(t)
	return n >= 1 && n <= MaxTitleRunes && !strings.ContainsFunc(t, unicode.IsControl)
}

// CreateConversation starts a group, or opens the direct chat of a pair (making it only when there
// is none). It is one transaction: the conversation row, its event counter and every member row
// commit together, so a refused member leaves nothing behind.
//
// A direct chat is unique per pair even when both people press "New chat" at once: each takes a
// transaction-scoped advisory lock named by the sorted pair before looking, so the second caller
// waits for the first's commit and then finds its conversation. A group has no such rule.
// Members are inserted in sorted order, which is what conv_members_admit's deadlock note asks of a
// multi-row add.
func (p *Pool) CreateConversation(ctx context.Context, n NewConversation) (CreatedConversation, error) {
	members := slices.DeleteFunc(slices.Clone(n.Members), func(m string) bool { return m == n.Creator || m == "" })
	slices.Sort(members)
	members = slices.Compact(members)
	title := strings.TrimSpace(n.Title)
	switch n.Kind {
	case "direct":
		if len(members) != 1 {
			return CreatedConversation{}, ErrBadMembers
		}
		title = ""
	case "group":
		if len(members) < 2 || len(members) > MaxNewGroupMembers {
			return CreatedConversation{}, ErrBadMembers
		}
		if !validTitle(title) {
			return CreatedConversation{}, ErrBadTitle
		}
	default:
		return CreatedConversation{}, ErrBadMembers
	}
	everyone := append([]string{n.Creator}, members...)
	slices.Sort(everyone)

	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return CreatedConversation{}, err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // nothing to undo after a commit

	var usable int
	if err := tx.QueryRow(ctx, `
		SELECT count(*) FROM users
		WHERE user_id = ANY ($1) AND disabled_at IS NULL AND login_name_norm IS NOT NULL`, everyone).Scan(&usable); err != nil {
		return CreatedConversation{}, err
	}
	if usable != len(everyone) {
		return CreatedConversation{}, ErrUnknownMember
	}

	if n.Kind == "direct" {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('direct:' || $1 || '|' || $2, 0))`, everyone[0], everyone[1]); err != nil {
			return CreatedConversation{}, err
		}
		var existing int64
		err := tx.QueryRow(ctx, `
			SELECT c.conv_id FROM conversations c
			WHERE c.kind = 'direct'
			  AND (SELECT count(*) FROM conv_members m WHERE m.conv_id = c.conv_id AND m.left_at IS NULL) = 2
			  AND EXISTS (SELECT 1 FROM conv_members m WHERE m.conv_id = c.conv_id AND m.user_id = $1 AND m.left_at IS NULL)
			  AND EXISTS (SELECT 1 FROM conv_members m WHERE m.conv_id = c.conv_id AND m.user_id = $2 AND m.left_at IS NULL)
			ORDER BY c.conv_id LIMIT 1`, everyone[0], everyone[1]).Scan(&existing)
		switch {
		case err == nil:
			return CreatedConversation{ConvID: existing, Kind: "direct"}, nil
		case !errors.Is(err, pgx.ErrNoRows):
			return CreatedConversation{}, err
		}
	}

	var id int64
	for attempt := 0; ; attempt++ {
		err := tx.QueryRow(ctx, `
			INSERT INTO conversations (conv_id, kind, title)
			VALUES (nextval('conversation_id_seq'), $1, NULLIF($2, ''))
			ON CONFLICT (conv_id) DO NOTHING
			RETURNING conv_id`, n.Kind, title).Scan(&id)
		if err == nil {
			break
		}
		if !errors.Is(err, pgx.ErrNoRows) || attempt+1 >= idAttempts {
			return CreatedConversation{}, err
		}
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO conv_members (conv_id, user_id, role)
		SELECT $1, u, CASE WHEN u = $2 AND $3 = 'group' THEN 'owner' ELSE 'member' END
		FROM unnest($4::text[]) AS u`, id, n.Creator, n.Kind, everyone); err != nil {
		return CreatedConversation{}, err
	}
	// v1 (spec §10 G1): every member's log gets a 'conv' update, so their other devices learn about
	// the new conversation. Last, as appendUpdates' lock order asks (user_pts after content rows).
	pts, err := appendUpdates(ctx, tx, UpdateConv, id, 0, everyone, 1, 0)
	if err != nil {
		return CreatedConversation{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return CreatedConversation{}, err
	}
	return CreatedConversation{ConvID: id, Kind: n.Kind, Title: title, Created: true, Pts: pts}, nil
}

// ConversationInfo is one row of a user's conversation list. Title is the group's own title, or for
// a direct chat the other person's display name; a group created before titles existed has none
// (nil) and the client falls back to its number. Peer is the other person's account in a direct chat.
// Members names everyone who has been in it, those who left too, so an old reaction still shows a name.
type ConversationInfo struct {
	ConvID      int64
	Kind        string
	Title, Peer *string
	MemberCount int
	Members     []Member
}

// Member is one account of a conversation as the list names it.
type Member struct {
	ID, DisplayName string
}

// ListConversations lists the conversations user is an active member of, newest first.
func (p *Pool) ListConversations(ctx context.Context, user string) ([]ConversationInfo, error) {
	rows, err := p.pgx.Query(ctx, `
		SELECT c.conv_id, c.kind,
		       CASE WHEN c.kind = 'direct' THEN peer.display_name ELSE c.title END,
		       peer.user_id,
		       (SELECT count(*) FROM conv_members a WHERE a.conv_id = c.conv_id AND a.left_at IS NULL)
		FROM conv_members me
		JOIN conversations c ON c.conv_id = me.conv_id
		LEFT JOIN LATERAL (
		    SELECT u.user_id, u.display_name
		    FROM conv_members o JOIN users u ON u.user_id = o.user_id
		    WHERE c.kind = 'direct' AND o.conv_id = c.conv_id AND o.user_id <> $1 AND o.left_at IS NULL
		    ORDER BY u.user_id LIMIT 1) AS peer ON true
		WHERE me.user_id = $1 AND me.left_at IS NULL
		ORDER BY c.updated_at DESC, c.conv_id DESC
		LIMIT $2`, user, maxListed)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ConversationInfo
	for rows.Next() {
		var c ConversationInfo
		if err := rows.Scan(&c.ConvID, &c.Kind, &c.Title, &c.Peer, &c.MemberCount); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := p.attachMembers(ctx, out); err != nil {
		return nil, err
	}
	return out, nil
}

// attachMembers fills each listed conversation's Members in one query, members who left included.
func (p *Pool) attachMembers(ctx context.Context, convs []ConversationInfo) error {
	if len(convs) == 0 {
		return nil
	}
	at := make(map[int64]int, len(convs))
	ids := make([]int64, len(convs))
	for i, c := range convs {
		at[c.ConvID] = i
		ids[i] = c.ConvID
		convs[i].Members = []Member{}
	}
	rows, err := p.pgx.Query(ctx, `
		SELECT m.conv_id, u.user_id, u.display_name
		FROM conv_members m JOIN users u ON u.user_id = m.user_id
		WHERE m.conv_id = ANY ($1)
		ORDER BY m.conv_id, u.user_id`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var conv int64
		var m Member
		if err := rows.Scan(&conv, &m.ID, &m.DisplayName); err != nil {
			return err
		}
		i := at[conv]
		convs[i].Members = append(convs[i].Members, m)
	}
	return rows.Err()
}

// SharedActivePeers keeps the candidates user may ask about: accounts that share a conversation with
// them in which both are still members (left_at IS NULL) and that are not disabled. The caller is never
// one of their own peers. A stranger, someone who left and an unknown name all drop out the same way,
// so the answer cannot be used to learn who exists. Sorted by account name.
func (p *Pool) SharedActivePeers(ctx context.Context, user string, candidates []string) ([]string, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	rows, err := p.pgx.Query(ctx, `
		SELECT DISTINCT o.user_id
		FROM conv_members me
		JOIN conv_members o ON o.conv_id = me.conv_id
		JOIN users u ON u.user_id = o.user_id
		WHERE me.user_id = $1 AND me.left_at IS NULL
		  AND o.user_id = ANY ($2) AND o.user_id <> $1 AND o.left_at IS NULL
		  AND u.disabled_at IS NULL
		ORDER BY o.user_id`, user, candidates)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}
