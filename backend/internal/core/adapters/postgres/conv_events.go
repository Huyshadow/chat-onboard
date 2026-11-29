package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// ConvEvent is one row of the conv_events view: a message, a recall or a react op of a chat.
// Rev is 0 and ReactKey, Op and Code are "" where the kind has none (a message has no rev; a
// rejected react has no rev but has a Code).
type ConvEvent struct {
	At                                             time.Time
	Kind                                           string // message, recall, react
	ServerID, Rev                                  int64
	ActorUser, ActorDevice, ClientID, ReactKey, Op string
	Status, Code                                   string
}

// ConvEvents returns the newest limit events of conv, oldest first. It reads the view only: no
// write path touches it and it takes no lock (`chat events <conv>`).
func (p *Pool) ConvEvents(ctx context.Context, conv int64, limit int) ([]ConvEvent, error) {
	rows, err := p.pgx.Query(ctx, `
		SELECT at, kind, server_id, COALESCE(rev, 0), actor_user, actor_device, client_id,
		       COALESCE(react_key, ''), COALESCE(op, ''), status, COALESCE(code, '')
		  FROM (SELECT * FROM conv_events WHERE conv_id = $1 ORDER BY at DESC LIMIT $2) newest
		 ORDER BY at`, conv, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (ConvEvent, error) {
		var e ConvEvent
		err := r.Scan(&e.At, &e.Kind, &e.ServerID, &e.Rev, &e.ActorUser, &e.ActorDevice, &e.ClientID,
			&e.ReactKey, &e.Op, &e.Status, &e.Code)
		return e, err
	})
}
