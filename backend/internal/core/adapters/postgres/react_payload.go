package postgres

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
)

// reactRef names one react update: the message and the rev it was written at.
type reactRef struct{ conv, serverID, rev int64 }

// reactPayloads builds the payload of each react update in refs, in two queries for all of them
// (spec §8.8, F2d): the message's CURRENT full reaction set (every member's count per react, sorted
// by user then react) and the op that wrote the update, read from react_ops by
// (conv_id, server_id, rev). The log stores no payload, so getDifference and the outbox sweeper both
// build it here. A set with no rows is an empty, non-nil slice (a cleared message still sends its
// empty set); a missing react_ops row leaves Op nil.
func reactPayloads(ctx context.Context, q querier, refs []reactRef) (map[reactRef]chat.ReactUpdate, error) {
	out := make(map[reactRef]chat.ReactUpdate, len(refs))
	if len(refs) == 0 {
		return out, nil
	}
	convs, ids, revs := make([]int64, len(refs)), make([]int64, len(refs)), make([]int64, len(refs))
	for i, r := range refs {
		convs[i], ids[i], revs[i] = r.conv, r.serverID, r.rev
	}
	type msgKey struct{ conv, serverID int64 }
	sets := map[msgKey][]chat.Reaction{}
	rows, err := q.Query(ctx,
		`SELECT conv_id, message_seq, user_id, react_key, count FROM message_reactions
		  WHERE (conv_id, message_seq) IN (SELECT conv_id, server_id FROM unnest($1::bigint[], $2::bigint[]) AS k(conv_id, server_id))
		  ORDER BY conv_id, message_seq, user_id, react_key`, convs, ids)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var k msgKey
		var r chat.Reaction
		if err := rows.Scan(&k.conv, &k.serverID, &r.User, &r.ReactKey, &r.Count); err != nil {
			rows.Close()
			return nil, err
		}
		sets[k] = append(sets[k], r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	ops := map[reactRef]*chat.ReactOpInfo{}
	orows, err := q.Query(ctx,
		`SELECT o.conv_id, o.server_id, o.rev, o.user_id, o.device_id, o.client_react_id,
		        COALESCE(o.react_key, ''), o.op, COALESCE(o.effect, '')
		   FROM react_ops o
		   JOIN unnest($1::bigint[], $2::bigint[], $3::bigint[]) AS k(conv_id, server_id, rev)
		     ON o.conv_id = k.conv_id AND o.server_id = k.server_id AND o.rev = k.rev`, convs, ids, revs)
	if err != nil {
		return nil, err
	}
	defer orows.Close()
	for orows.Next() {
		var ref reactRef
		var op chat.ReactOpInfo
		if err := orows.Scan(&ref.conv, &ref.serverID, &ref.rev, &op.User, &op.Device, &op.ClientReactID, &op.ReactKey, &op.Op, &op.Effect); err != nil {
			return nil, err
		}
		op.Rev = ref.rev
		ops[ref] = &op
	}
	if err := orows.Err(); err != nil {
		return nil, err
	}
	for _, r := range refs {
		set := sets[msgKey{r.conv, r.serverID}]
		if set == nil {
			set = []chat.Reaction{}
		}
		out[r] = chat.ReactUpdate{ServerID: r.serverID, Rev: r.rev, Rows: set, Op: ops[r]}
	}
	return out, nil
}
