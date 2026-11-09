package identity_test

import (
	"bytes"
	"context"
	"errors"
	"testing"

	appidentity "github.com/huydang/backend/internal/core/application/identity"
)

type fakeKeys struct {
	published []appidentity.DeviceKeys
	opks      []appidentity.PreKey
}

func (f *fakeKeys) PublishKeys(_ context.Context, k appidentity.DeviceKeys, opks []appidentity.PreKey) error {
	f.published = append(f.published, k)
	f.opks = opks
	return nil
}
func (f *fakeKeys) Bundles(context.Context, string, string) ([]appidentity.DeviceBundle, error) {
	return nil, appidentity.ErrNoDevice
}
func (f *fakeKeys) Devices(context.Context, string) ([]appidentity.DeviceKeys, error) {
	return nil, nil
}
func (f *fakeKeys) PreKeyCount(context.Context, string, string) (int, error) { return 0, nil }
func (f *fakeKeys) ConvDevices(context.Context, int64) ([]appidentity.DeviceKeys, error) {
	return nil, nil
}

type fakeBox struct{ posted []appidentity.Mail }

func (f *fakeBox) PostMail(_ context.Context, items []appidentity.Mail) error {
	f.posted = append(f.posted, items...)
	return nil
}
func (f *fakeBox) FetchMail(context.Context, string, string) ([]appidentity.Mail, error) {
	return nil, nil
}
func (f *fakeBox) AckMail(context.Context, string, string, []int64) error { return nil }

type fakeModes struct{}

func (fakeModes) EnableE2EE(context.Context, int64) (int64, error)      { return 0, nil }
func (fakeModes) E2EESince(context.Context, int64) (int64, bool, error) { return 0, false, nil }

type noMembers struct{}

func (noMembers) IsMember(context.Context, int64, string) (bool, error) { return false, nil }

func key(n int) []byte { return bytes.Repeat([]byte{1}, n) }

// TestPublishUsesTheCallerAndChecksSizes: the device a key is stored for is the caller's, never
// one named in the request, and a malformed request (wrong key sizes, too many prekeys) stores
// nothing.
func TestPublishUsesTheCallerAndChecksSizes(t *testing.T) {
	fk := &fakeKeys{}
	svc := appidentity.NewKeyService(fk, fakeModes{}, noMembers{})
	good := appidentity.PublishInput{IKSig: key(32), IKDH: key(32), SPKID: 7, SPK: key(32), SPKSig: key(64),
		OPKs: []appidentity.PreKey{{ID: 1, Pub: key(32)}}}
	if err := svc.Publish(context.Background(), appidentity.Caller{User: "bob", Device: "phone"}, good); err != nil {
		t.Fatal(err)
	}
	if len(fk.published) != 1 || fk.published[0].User != "bob" || fk.published[0].Device != "phone" || fk.published[0].SPKID != 7 {
		t.Fatalf("stored %+v, want bob/phone's keys", fk.published)
	}
	bad := []appidentity.PublishInput{
		{IKSig: key(31), IKDH: key(32), SPK: key(32), SPKSig: key(64)},
		{IKSig: key(32), IKDH: key(31), SPK: key(32), SPKSig: key(64)},
		{IKSig: key(32), IKDH: key(32), SPK: key(31), SPKSig: key(64)},
		{IKSig: key(32), IKDH: key(32), SPK: key(32), SPKSig: key(63)},
		{IKSig: key(32), IKDH: key(32), SPK: key(32), SPKSig: key(64), OPKs: []appidentity.PreKey{{ID: 1, Pub: key(31)}}},
		{IKSig: key(32), IKDH: key(32), SPK: key(32), SPKSig: key(64), OPKs: make([]appidentity.PreKey, appidentity.MaxOPKs+1)},
	}
	for i, in := range bad {
		if err := svc.Publish(context.Background(), appidentity.Caller{User: "bob", Device: "phone"}, in); !errors.Is(err, appidentity.ErrBadRequest) {
			t.Errorf("malformed request %d: err = %v, want ErrBadRequest", i, err)
		}
	}
	if len(fk.published) != 1 {
		t.Fatalf("a refused request stored keys: %d publishes", len(fk.published))
	}
}

// TestConvKeysRefuseNonMembers: reading a conversation's devices or switching its mode needs
// membership, and a bad id is refused before the membership question is asked.
func TestConvKeysRefuseNonMembers(t *testing.T) {
	svc := appidentity.NewKeyService(&fakeKeys{}, fakeModes{}, noMembers{})
	c := appidentity.Caller{User: "carol", Device: "d"}
	if _, err := svc.Conv(context.Background(), c, 1); !errors.Is(err, appidentity.ErrNotMember) {
		t.Fatalf("Conv by a non-member = %v, want ErrNotMember", err)
	}
	if _, err := svc.Enable(context.Background(), c, 1); !errors.Is(err, appidentity.ErrNotMember) {
		t.Fatalf("Enable by a non-member = %v, want ErrNotMember", err)
	}
	if _, err := svc.Conv(context.Background(), c, 0); !errors.Is(err, appidentity.ErrBadRequest) {
		t.Fatalf("Conv 0 = %v, want ErrBadRequest", err)
	}
}

// TestMailPostSetsSenderAndChecksLimits: the sender of every item is the caller, whatever the
// request said, and an empty batch, an empty or oversized item or an item without a recipient
// is refused with nothing queued.
func TestMailPostSetsSenderAndChecksLimits(t *testing.T) {
	box := &fakeBox{}
	svc := appidentity.NewMailService(box)
	c := appidentity.Caller{User: "alice", Device: "phone"}
	if err := svc.Post(context.Background(), c, []appidentity.Outgoing{{ToUser: "bob", ToDevice: "pc", Sealed: []byte("x")}}); err != nil {
		t.Fatal(err)
	}
	if len(box.posted) != 1 || box.posted[0].FromUser != "alice" || box.posted[0].FromDevice != "phone" {
		t.Fatalf("queued %+v, want one item from alice/phone", box.posted)
	}
	for name, items := range map[string][]appidentity.Outgoing{
		"empty batch":  nil,
		"no recipient": {{ToUser: "", ToDevice: "pc", Sealed: []byte("x")}},
		"no device":    {{ToUser: "bob", ToDevice: "", Sealed: []byte("x")}},
		"empty item":   {{ToUser: "bob", ToDevice: "pc"}},
		"huge item":    {{ToUser: "bob", ToDevice: "pc", Sealed: make([]byte, appidentity.MaxMailItem+1)}},
		"huge batch":   make([]appidentity.Outgoing, appidentity.MaxMail+1),
	} {
		if err := svc.Post(context.Background(), c, items); !errors.Is(err, appidentity.ErrBadRequest) {
			t.Errorf("%s: err = %v, want ErrBadRequest", name, err)
		}
	}
	if len(box.posted) != 1 {
		t.Fatalf("a refused batch queued items: %d", len(box.posted))
	}
	if err := svc.Ack(context.Background(), c, nil); !errors.Is(err, appidentity.ErrBadRequest) {
		t.Fatalf("Ack with no ids = %v, want ErrBadRequest", err)
	}
}
