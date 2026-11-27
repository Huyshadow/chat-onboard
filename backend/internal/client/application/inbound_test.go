package application

import (
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

func msgUpdate(pts, conv, serverID int64, body string) chat.Update {
	return chat.Update{Pts: pts, PtsCount: 1, Kind: chat.UpdateMessage, ConvID: conv, ServerID: serverID,
		Message: &chat.Message{ConvID: conv, ServerID: serverID, Sender: "bob", Body: body}}
}

// TestEngineAppliesInPtsOrder: updates pushed out of order are held until the gap fills, then
// applied in pts order; a redelivered pts is dropped; our own ACK fills its pts.
func TestEngineAppliesInPtsOrder(t *testing.T) {
	e, cmds, out := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Pushed{Updates: []chat.Update{msgUpdate(2, 1, 2, "second")}})
	if strings.Contains(out.String(), "second") {
		t.Fatal("pts 2 applied before pts 1")
	}
	e.Handle(Pushed{Updates: []chat.Update{msgUpdate(1, 1, 1, "first")}})
	got := out.String()
	if i, j := strings.Index(got, "first"), strings.Index(got, "second"); i < 0 || j < i {
		t.Fatalf("output = %q, want first then second", got)
	}
	e.Handle(Pushed{Updates: []chat.Update{msgUpdate(2, 1, 2, "second-again")}})
	e.Handle(AckBatch{ConvID: 1, Items: []AckItem{{ClientMsgID: "x", Status: AckOK, ServerID: 3, Pts: 3, PtsCount: 1}}})
	e.Handle(Pushed{Updates: []chat.Update{msgUpdate(4, 1, 4, "fourth")}})
	if strings.Contains(out.String(), "second-again") || !strings.Contains(out.String(), "fourth") {
		t.Fatalf("output = %q, want the redelivery dropped and pts 4 applied after my ACK at 3", out.String())
	}
	if e.st.GetPts() != 4 || e.st.Cursor(1) != 4 {
		t.Fatalf("pts %d cursor %d, want 4 and 4", e.st.GetPts(), e.st.Cursor(1))
	}
	if d, _ := cmds.calls(); len(d) != 0 {
		t.Fatalf("getDifference called %v; no gap stayed open", d)
	}
}

// TestEngineGapCallsDifference: a gap still open after GapWait means a lost push: getDifference
// from the device's pts. Its page fills the gap and the held update applies after it, once.
func TestEngineGapCallsDifference(t *testing.T) {
	old := GapWait
	GapWait = 30 * time.Millisecond
	t.Cleanup(func() { GapWait = old })
	e, cmds, out := newEngine(t, &memStore{}, EngineOptions{})
	e.Handle(Pushed{Updates: []chat.Update{msgUpdate(3, 1, 3, "three")}})
	waitFor(t, "getDifference", func() bool { d, _ := cmds.calls(); return len(d) == 1 })
	if d, _ := cmds.calls(); d[0] != 0 {
		t.Fatalf("getDifference from %d, want 0", d[0])
	}
	e.Handle(DifferenceResult{Updates: []chat.Update{msgUpdate(1, 1, 1, "one"), msgUpdate(2, 1, 2, "two"), msgUpdate(3, 1, 3, "three")}, Pts: 3})
	got := out.String()
	if strings.Count(got, "] three") != 1 || strings.Index(got, "] one") > strings.Index(got, "] two") {
		t.Fatalf("output = %q, want one, two, three once each in order", got)
	}
	if e.st.GetPts() != 3 {
		t.Fatalf("pts = %d, want 3", e.st.GetPts())
	}
}

// TestEngineTooFarLoadsHistory: a too_far answer resets pts to the snapshot's and loads history for
// each conversation whose head is past this device's cursor.
func TestEngineTooFarLoadsHistory(t *testing.T) {
	e, cmds, _ := newEngine(t, &memStore{}, EngineOptions{})
	e.st.SetPts(500) // e.g. the server's data was wiped: our pts is ahead of its
	e.st.SkipTo(2, 9)
	e.Handle(DifferenceResult{TooFar: &chat.TooFar{Pts: 40, Convs: []chat.ConvHead{{ConvID: 1, LastServerID: 7}, {ConvID: 2, LastServerID: 9}}}})
	if e.st.GetPts() != 40 {
		t.Fatalf("pts = %d, want the snapshot's 40", e.st.GetPts())
	}
	if _, h := cmds.calls(); len(h) != 1 || h[0] != 1 {
		t.Fatalf("history asked for %v, want [1] (conv 2 is up to date)", h)
	}
	e.Handle(HistoryResult{ConvID: 1, Messages: []chat.Message{{ConvID: 1, ServerID: 6, Body: "six"}, {ConvID: 1, ServerID: 7, Body: "seven"}}})
	if e.st.Cursor(1) != 7 {
		t.Fatalf("cursor = %d, want 7", e.st.Cursor(1))
	}
}
