package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// The E2EE key directory, mailbox and per-conversation mode (ZL-M7 A10, E2EE.md §4). Everything
// stored here is public (identity keys, prekeys) or opaque (mail is sealed by the client): the
// server can route keys but never use them. It is still the trust point of the whole scheme:
// whoever controls these rows can add a device to a user, which is what safety numbers expose.

// DeviceKeys is one device's published identity and signed prekey.
type DeviceKeys struct {
	User, Device string
	IKSig, IKDH  []byte
	SPKID        int64
	SPK, SPKSig  []byte
}

// PreKey is one one-time prekey.
type PreKey struct {
	ID  int64
	Pub []byte
}

// DeviceBundle is what an initiator needs for one device: its keys and at most one popped OTPK.
type DeviceBundle struct {
	DeviceKeys
	OPK *PreKey // nil when the device has run out: X3DH still works, with weaker first-message guarantees
}

// Mail is one sealed item waiting for a device (a sender-key distribution message).
type Mail struct {
	ID                   int64
	ToUser, ToDevice     string
	FromUser, FromDevice string
	Sealed               []byte
}

// ErrNoDevice means a user has published no keys yet, so nobody can encrypt to them.
var ErrNoDevice = errors.New("store: no E2EE device")

// PublishKeys registers or replaces a device's identity and signed prekey, and adds one-time
// prekeys. Replacing the identity is how a reinstalled app shows up, and exactly what a safety
// number change warns about. On a NEW identity the device's old one-time prekeys are deleted:
// their private halves died with the old install, and handing them out would make every new
// session to this device fail (review #4). A prekey id that already exists is replaced too.
func (s *Store) PublishKeys(ctx context.Context, k DeviceKeys, opks []PreKey) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx,
		`DELETE FROM e2e_prekeys p USING e2e_devices d
		  WHERE p.user_id = $1 AND p.device = $2 AND d.user_id = $1 AND d.device = $2
		    AND (d.ik_sig <> $3 OR d.ik_dh <> $4)`, k.User, k.Device, k.IKSig, k.IKDH); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO e2e_devices (user_id, device, ik_sig, ik_dh, spk_id, spk, spk_sig)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)
		 ON CONFLICT (user_id, device) DO UPDATE SET ik_sig = $3, ik_dh = $4, spk_id = $5, spk = $6, spk_sig = $7`,
		k.User, k.Device, k.IKSig, k.IKDH, k.SPKID, k.SPK, k.SPKSig); err != nil {
		return err
	}
	for _, p := range opks {
		if _, err := tx.Exec(ctx,
			`INSERT INTO e2e_prekeys (user_id, device, key_id, pub) VALUES ($1, $2, $3, $4)
			 ON CONFLICT (user_id, device, key_id) DO UPDATE SET pub = EXCLUDED.pub`, k.User, k.Device, p.ID, p.Pub); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// Bundles returns one bundle per device of user, each with a one-time prekey popped from the
// directory. The pop is DELETE … FOR UPDATE SKIP LOCKED RETURNING: two initiators fetching at
// the same instant get different prekeys (competing consumers, as in ClaimStale), never the
// same one, because an OTPK used twice is no longer one-time.
//
// device "" means every device of user; otherwise only that one.
func (s *Store) Bundles(ctx context.Context, user, device string) ([]DeviceBundle, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT user_id, device, ik_sig, ik_dh, spk_id, spk, spk_sig FROM e2e_devices
		  WHERE user_id = $1 AND ($2 = '' OR device = $2) ORDER BY device`, user, device)
	if err != nil {
		return nil, err
	}
	devs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (DeviceKeys, error) {
		var k DeviceKeys
		err := r.Scan(&k.User, &k.Device, &k.IKSig, &k.IKDH, &k.SPKID, &k.SPK, &k.SPKSig)
		return k, err
	})
	if err != nil {
		return nil, err
	}
	if len(devs) == 0 {
		return nil, ErrNoDevice
	}
	out := make([]DeviceBundle, 0, len(devs))
	for _, d := range devs {
		b := DeviceBundle{DeviceKeys: d}
		var p PreKey
		err := s.pool.QueryRow(ctx,
			`DELETE FROM e2e_prekeys WHERE (user_id, device, key_id) =
			   (SELECT user_id, device, key_id FROM e2e_prekeys WHERE user_id = $1 AND device = $2
			     ORDER BY key_id LIMIT 1 FOR UPDATE SKIP LOCKED)
			 RETURNING key_id, pub`, d.User, d.Device).Scan(&p.ID, &p.Pub)
		switch {
		case err == nil:
			b.OPK = &p
		case !errors.Is(err, pgx.ErrNoRows):
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}

// Devices lists a user's published devices without popping anything: what a safety number is
// computed over.
func (s *Store) Devices(ctx context.Context, user string) ([]DeviceKeys, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT user_id, device, ik_sig, ik_dh, spk_id, spk, spk_sig FROM e2e_devices WHERE user_id = $1 ORDER BY device`, user)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (DeviceKeys, error) {
		var k DeviceKeys
		err := r.Scan(&k.User, &k.Device, &k.IKSig, &k.IKDH, &k.SPKID, &k.SPK, &k.SPKSig)
		return k, err
	})
}

// PreKeyCount is how many one-time prekeys a device has left; the client refills when low.
func (s *Store) PreKeyCount(ctx context.Context, user, device string) (int, error) {
	var n int
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM e2e_prekeys WHERE user_id = $1 AND device = $2`, user, device).Scan(&n)
	return n, err
}

// ConvDevices lists the published identity of every device of every member of conv: the set a
// sender must hand its sender key to. This is the point where a client trusts the server.
// Someone who left keeps their row (and reactions), but loses access: their devices are not listed.
func (s *Store) ConvDevices(ctx context.Context, conv int64) ([]DeviceKeys, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT d.user_id, d.device, d.ik_sig, d.ik_dh, d.spk_id, d.spk, d.spk_sig
		   FROM conv_members m JOIN e2e_devices d ON d.user_id = m.user_id
		  WHERE m.conv_id = $1 AND m.left_at IS NULL ORDER BY d.user_id, d.device`, conv)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (DeviceKeys, error) {
		var k DeviceKeys
		err := r.Scan(&k.User, &k.Device, &k.IKSig, &k.IKDH, &k.SPKID, &k.SPK, &k.SPKSig)
		return k, err
	})
}

// PostMail queues sealed items for devices, all or none.
func (s *Store) PostMail(ctx context.Context, items []Mail) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, m := range items {
		if _, err := tx.Exec(ctx,
			`INSERT INTO e2e_mail (to_user, to_device, from_user, from_device, sealed) VALUES ($1, $2, $3, $4, $5)`,
			m.ToUser, m.ToDevice, m.FromUser, m.FromDevice, m.Sealed); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// FetchMail returns a device's queued items, oldest first. They stay until AckMail: a client that
// crashes after fetching but before storing the keys fetches them again.
func (s *Store) FetchMail(ctx context.Context, user, device string) ([]Mail, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, to_user, to_device, from_user, from_device, sealed FROM e2e_mail
		  WHERE to_user = $1 AND to_device = $2 ORDER BY id LIMIT 500`, user, device)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Mail, error) {
		var m Mail
		err := r.Scan(&m.ID, &m.ToUser, &m.ToDevice, &m.FromUser, &m.FromDevice, &m.Sealed)
		return m, err
	})
}

// AckMail deletes exactly the listed items of a device. Not "everything up to the highest id":
// a bigserial id is taken at INSERT but becomes visible at COMMIT, so id 10 can commit after
// id 11. A device that fetched [11] and deleted "≤ 11" would erase 10 unread, and the sender
// key inside it would be lost for good (found in the ZL-M7 branch review).
func (s *Store) AckMail(ctx context.Context, user, device string, ids []int64) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM e2e_mail WHERE to_user = $1 AND to_device = $2 AND id = ANY($3)`, user, device, ids)
	return err
}

// EnableE2EE switches conv to end-to-end encryption from the next message on: the current last
// seq is recorded, and every later SEND must be sealed. It is one-way (there is no "disable",
// since a server that could silently switch a conversation back to plaintext would defeat the
// point) and idempotent.
func (s *Store) EnableE2EE(ctx context.Context, conv int64) (since int64, err error) {
	err = s.pool.QueryRow(ctx,
		`INSERT INTO e2e_convs (conv_id, since_seq)
		 VALUES ($1, (SELECT COALESCE(MAX(seq), 0) FROM messages WHERE conv_id = $1))
		 ON CONFLICT (conv_id) DO UPDATE SET conv_id = EXCLUDED.conv_id
		 RETURNING since_seq`, conv).Scan(&since)
	return since, err
}

// E2EESince reports whether conv is end-to-end encrypted and since which seq.
func (s *Store) E2EESince(ctx context.Context, conv int64) (since int64, on bool, err error) {
	err = s.pool.QueryRow(ctx, `SELECT since_seq FROM e2e_convs WHERE conv_id = $1`, conv).Scan(&since)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	return since, err == nil, err
}
