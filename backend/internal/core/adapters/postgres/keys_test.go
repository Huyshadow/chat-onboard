package postgres

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	appidentity "github.com/huydang/backend/internal/core/application/identity"
)

// publish registers user/device with n one-time prekeys numbered from 1.
func publish(t *testing.T, st fixture, user, device string, n int) {
	t.Helper()
	var opks []appidentity.PreKey
	for i := 1; i <= n; i++ {
		opks = append(opks, appidentity.PreKey{ID: int64(i), Pub: []byte(fmt.Sprintf("opk-%d", i))})
	}
	k := appidentity.DeviceKeys{User: user, Device: device, IKSig: []byte("sig-" + device), IKDH: []byte("dh-" + device),
		SPKID: 1, SPK: []byte("spk"), SPKSig: []byte("spksig")}
	if err := st.PublishKeys(context.Background(), k, opks); err != nil {
		t.Fatal(err)
	}
}

// TestPrekeyPopIsOnce (ZL-M7 E2): 50 initiators fetch bob's bundle at the same instant. Each
// one-time prekey must go to at most one of them; handing one out twice would let two sessions
// share a secret input the protocol promises is used once. 30 prekeys: 30 fetches get distinct
// ones, the other 20 get none and fall back to the signed prekey only.
func TestPrekeyPopIsOnce(t *testing.T) {
	st := open(t)
	publish(t, st, "bob", "pc", 30)
	var mu sync.Mutex
	seen := map[int64]int{}
	none := 0
	var wg sync.WaitGroup
	for range 50 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			bs, err := st.Bundles(context.Background(), "bob", "")
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if bs[0].OPK == nil {
				none++
				return
			}
			seen[bs[0].OPK.ID]++
		}()
	}
	wg.Wait()
	for id, n := range seen {
		if n > 1 {
			t.Errorf("one-time prekey %d handed out %d times", id, n)
		}
	}
	if len(seen) != 30 || none != 20 {
		t.Fatalf("%d distinct prekeys and %d without, want 30 and 20", len(seen), none)
	}
	if n, _ := st.PreKeyCount(context.Background(), "bob", "pc"); n != 0 {
		t.Fatalf("%d prekeys left, want 0", n)
	}
}

// TestBundlesCoverEveryDevice: a sender must reach all of a user's devices, so a bundle request
// returns one per device; a user with none is ErrNoDevice (nobody can encrypt to them yet).
func TestBundlesCoverEveryDevice(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	if _, err := st.Bundles(ctx, "bob", ""); !errors.Is(err, appidentity.ErrNoDevice) {
		t.Fatalf("no devices: %v, want ErrNoDevice", err)
	}
	publish(t, st, "bob", "pc", 1)
	publish(t, st, "bob", "phone", 1)
	bs, err := st.Bundles(ctx, "bob", "")
	if err != nil || len(bs) != 2 || bs[0].Device != "pc" || bs[1].Device != "phone" {
		t.Fatalf("bundles = %+v, %v", bs, err)
	}
	devs, err := st.ConvDevices(ctx, 1) // conv 1 = alice, bob; only bob published
	if err != nil || len(devs) != 2 {
		t.Fatalf("conv devices = %+v, %v; want bob's two", devs, err)
	}
}

// TestMailUntilAck: mail survives a fetch (a crash before the keys are stored must not lose
// them) and goes away only when acknowledged.
func TestMailUntilAck(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	if err := st.PostMail(ctx, []appidentity.Mail{{ToUser: "bob", ToDevice: "pc", FromUser: "alice", FromDevice: "phone", Sealed: []byte("x")}}); err != nil {
		t.Fatal(err)
	}
	m1, _ := st.FetchMail(ctx, "bob", "pc")
	m2, _ := st.FetchMail(ctx, "bob", "pc")
	if len(m1) != 1 || len(m2) != 1 {
		t.Fatalf("fetches = %d, %d; want the item twice until acked", len(m1), len(m2))
	}
	st.AckMail(ctx, "bob", "pc", []int64{m1[0].ID})
	if m3, _ := st.FetchMail(ctx, "bob", "pc"); len(m3) != 0 {
		t.Fatalf("after ack: %d items", len(m3))
	}
}

// TestEnableE2EEIsOneWayFromNow: switching a conversation on records the current newest server_id, so
// clients know which history is plaintext; switching again changes nothing.
func TestEnableE2EEIsOneWayFromNow(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	st.Save(ctx, msg("a"), 1, nil)
	st.Save(ctx, msg("b"), 2, nil)
	since, err := st.EnableE2EE(ctx, 1)
	if err != nil || since != 2 {
		t.Fatalf("since = %d, %v; want 2", since, err)
	}
	st.Save(ctx, msg("c"), 3, nil)
	if again, _ := st.EnableE2EE(ctx, 1); again != 2 {
		t.Fatalf("enabling twice moved since to %d", again)
	}
	if s, on, _ := st.E2EESince(ctx, 1); !on || s != 2 {
		t.Fatalf("E2EESince = %d %v", s, on)
	}
	if _, on, _ := st.E2EESince(ctx, 2); on {
		t.Fatal("conv 2 is not E2EE")
	}
}

// TestAckDeletesOnlyWhatWasRead (ZL-M7 review #3): item 10 is still uncommitted when the device
// fetches item 11; acknowledging 11 must not delete 10, which the device has never seen.
func TestAckDeletesOnlyWhatWasRead(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	slow, err := st.pgx.Begin(ctx) // "transaction X" takes the lower id and commits later
	if err != nil {
		t.Fatal(err)
	}
	var lower int64
	if err := slow.QueryRow(ctx, `INSERT INTO e2e_mail (to_user, to_device, from_user, from_device, sealed)
		VALUES ('bob', 'pc', 'alice', 'phone', 'x') RETURNING id`).Scan(&lower); err != nil {
		t.Fatal(err)
	}
	st.PostMail(ctx, []appidentity.Mail{{ToUser: "bob", ToDevice: "pc", FromUser: "carol", FromDevice: "pc", Sealed: []byte("y")}})
	seen, _ := st.FetchMail(ctx, "bob", "pc")
	if len(seen) != 1 || seen[0].ID <= lower {
		t.Fatalf("fetched %+v, want only the higher, committed id", seen)
	}
	if err := slow.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	st.AckMail(ctx, "bob", "pc", []int64{seen[0].ID})
	left, _ := st.FetchMail(ctx, "bob", "pc")
	if len(left) != 1 || left[0].ID != lower {
		t.Fatalf("after acking the item it read, left = %+v; want the late-committing item %d still there", left, lower)
	}
}

// TestReinstallDropsOldPrekeys (ZL-M7 review #4): bob reinstalls (new identity, same device
// name) while the database keeps his old one-time prekeys. Their private halves are gone, so the
// directory must stop handing them out: the first bundle after the reinstall carries a prekey
// from the NEW batch.
func TestReinstallDropsOldPrekeys(t *testing.T) {
	st := open(t)
	ctx := context.Background()
	publish(t, st, "bob", "pc", 50)
	k := appidentity.DeviceKeys{User: "bob", Device: "pc", IKSig: []byte("new-sig"), IKDH: []byte("new-dh"), SPKID: 1, SPK: []byte("spk2"), SPKSig: []byte("s")}
	if err := st.PublishKeys(ctx, k, []appidentity.PreKey{{ID: 1, Pub: []byte("fresh-1")}}); err != nil {
		t.Fatal(err)
	}
	if n, _ := st.PreKeyCount(ctx, "bob", "pc"); n != 1 {
		t.Fatalf("%d prekeys after reinstall, want only the new one", n)
	}
	bs, _ := st.Bundles(ctx, "bob", "pc")
	if bs[0].OPK == nil || string(bs[0].OPK.Pub) != "fresh-1" {
		t.Fatalf("bundle after reinstall = %+v, want the new prekey", bs[0].OPK)
	}
}

// TestDevicesListsWithoutPopping: Devices (the safety-number input) returns every published
// device of the user in device order, never another user's, and must not consume prekeys.
func TestDevicesListsWithoutPopping(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	publish(t, st, "bob", "pc", 3)
	publish(t, st, "bob", "phone", 2)
	publish(t, st, "alice", "phone", 1)
	devs, err := st.Devices(ctx, "bob")
	if err != nil || len(devs) != 2 || devs[0].Device != "pc" || devs[1].Device != "phone" || devs[0].User != "bob" {
		t.Fatalf("Devices(bob) = %+v (%v), want pc then phone", devs, err)
	}
	if string(devs[0].IKSig) != "sig-pc" || devs[0].SPKID != 1 {
		t.Fatalf("device keys not round-tripped: %+v", devs[0])
	}
	if n, _ := st.PreKeyCount(ctx, "bob", "pc"); n != 3 {
		t.Fatalf("Devices consumed prekeys: %d left, want 3", n)
	}
	if none, err := st.Devices(ctx, "nobody"); err != nil || len(none) != 0 {
		t.Fatalf("Devices(nobody) = %+v (%v), want empty", none, err)
	}
}
