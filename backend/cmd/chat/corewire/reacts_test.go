package corewire_test

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appmedia "github.com/huydang/backend/internal/core/application/media"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// newReactsEnv serves /media and the react catalogue routes from one mux over one blob directory,
// as core.go does.
func newReactsEnv(t *testing.T) *mediaEnv {
	t.Helper()
	st, err := postgres.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	dir := t.TempDir()
	mux := http.NewServeMux()
	media := corewire.NewMedia(corewire.MediaConfig{Store: st, Dir: dir})
	mux.Handle("/media", media)
	mux.Handle("/media/", media)
	corewire.MountReacts(mux, corewire.ReactsConfig{Store: st, Dir: dir})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &mediaEnv{t: t, st: st, srv: srv, dir: dir}
}

// uploadReact uploads data with purpose "react" and returns the media id.
func (e *mediaEnv) uploadReact(user string, data []byte, mime string) string {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"size": len(data), "sha256": hexSum(data), "mime": mime, "name": "r.bin", "purpose": "react"})
	resp, body := e.do(user, http.MethodPost, "/media", b, nil)
	if resp.StatusCode != http.StatusOK {
		e.t.Fatalf("POST /media = %d %s", resp.StatusCode, body)
	}
	var up struct {
		MediaID   string `json:"media_id"`
		ChunkSize int    `json:"chunk_size"`
	}
	json.Unmarshal(body, &up)
	for n := 0; n*up.ChunkSize < len(data); n++ {
		chunk := data[n*up.ChunkSize : min((n+1)*up.ChunkSize, len(data))]
		e.do(user, http.MethodPut, "/media/"+up.MediaID+"/chunks/"+strconv.Itoa(n), chunk, map[string]string{"X-Chunk-Sha256": hexSum(chunk)})
	}
	if resp, _ := e.do(user, http.MethodPost, "/media/"+up.MediaID+"/complete", nil, nil); resp.StatusCode != http.StatusOK {
		e.t.Fatalf("complete = %d", resp.StatusCode)
	}
	return up.MediaID
}

// custom posts POST /reacts/custom and returns the status and the decoded answer.
func (e *mediaEnv) custom(user string, req proto.CustomReactRequest) (int, proto.CustomReactResult) {
	e.t.Helper()
	b, _ := json.Marshal(req)
	resp, body := e.do(user, http.MethodPost, "/reacts/custom", b, nil)
	var out proto.CustomReactResult
	json.Unmarshal(body, &out)
	return resp.StatusCode, out
}

func (e *mediaEnv) ready(user string, req proto.CustomReactRequest) proto.CustomReactResult {
	e.t.Helper()
	code, out := e.custom(user, req)
	if code != http.StatusOK || out.Status != proto.ReactStatusReady || out.ReactKey == "" || out.React == nil {
		e.t.Fatalf("POST /reacts/custom = %d %+v, want ready", code, out)
	}
	return out
}

func pngOf(c color.Color, side int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, side, side))
	for x := range side {
		for y := range side {
			img.Set(x, y, c)
		}
	}
	var b bytes.Buffer
	png.Encode(&b, img)
	return b.Bytes()
}

// svgOf is an 8x8 square of fill.
func svgOf(fill string) []byte {
	return []byte(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="` + fill + `"/></svg>`)
}

// svgReact uploads svg and a client-rendered still as user's: the request to post for it.
func (e *mediaEnv) svgReact(user string, svg []byte, name string) proto.CustomReactRequest {
	e.t.Helper()
	return proto.CustomReactRequest{MediaID: e.uploadReact(user, svg, "image/svg+xml"), Name: name,
		StillMediaID: e.uploadReact(user, pngOf(red, 4), "image/png")}
}

const lottieDoc = `{"v":"5.7.4","fr":30,"ip":0,"op":30,"w":8,"h":8,"layers":[]}`

var red = color.RGBA{255, 0, 0, 255}

// TestCustomSVGReady: an SVG becomes a ready react of the caller's at rev 1; it draws from the
// client-rendered still, has no animation, and is in the caller's catalogue.
func TestCustomSVGReady(t *testing.T) {
	e := newReactsEnv(t)
	req := e.svgReact("alice", svgOf("red"), "Red")
	out := e.ready("alice", req)
	r := out.React
	if out.Rev != 1 || r.Renderer != "svg" || r.StaticPath != "media/"+req.StillMediaID || r.AnimationPath != nil ||
		r.OwnerID == nil || *r.OwnerID != "alice" || r.Name != "Red" || r.Deleted {
		t.Fatalf("react = %+v", r)
	}
	var cat proto.ReactCatalogue
	e.getJSON("alice", "/reacts", &cat)
	found := false
	for _, x := range cat.Reacts {
		found = found || x.ReactKey == out.ReactKey
	}
	if !found {
		t.Fatalf("catalogue %+v has no %s", cat.Reacts, out.ReactKey)
	}
}

// TestCustomSVGNeedsStill: like a Lottie, an SVG needs its client-rendered still.
func TestCustomSVGNeedsStill(t *testing.T) {
	e := newReactsEnv(t)
	id := e.uploadReact("alice", svgOf("red"), "image/svg+xml")
	if code, _ := e.custom("alice", proto.CustomReactRequest{MediaID: id, Name: "Red"}); code != http.StatusBadRequest {
		t.Fatalf("no still = %d, want 400", code)
	}
}

// TestCustomLottieNeedsStill: Lottie JSON needs the client-rendered still (Ruling R4): none is a
// bad request, a still that is not a PNG is bad_format, a PNG still makes it ready.
func TestCustomLottieNeedsStill(t *testing.T) {
	e := newReactsEnv(t)
	id := e.uploadReact("alice", []byte(lottieDoc), "application/json")
	if code, _ := e.custom("alice", proto.CustomReactRequest{MediaID: id, Name: "Dance"}); code != http.StatusBadRequest {
		t.Fatalf("no still = %d, want 400", code)
	}
	notPNG := e.uploadReact("alice", svgOf("red"), "image/svg+xml")
	if code, out := e.custom("alice", proto.CustomReactRequest{MediaID: id, Name: "Dance", StillMediaID: notPNG}); code != http.StatusUnprocessableEntity || out.Error != proto.ReactErrBadFormat {
		t.Fatalf("bad still = %d %+v, want 422 bad_format", code, out)
	}
	still := e.uploadReact("alice", pngOf(red, 4), "image/png")
	r := e.ready("alice", proto.CustomReactRequest{MediaID: id, Name: "Dance", StillMediaID: still}).React
	if r.Renderer != "lottie" || r.StaticPath != "media/"+still || r.AnimationPath == nil || *r.AnimationPath != "media/"+id {
		t.Fatalf("react = %+v", r)
	}
}

// TestCustomBadFormatRejected: anything that is not SVG or Lottie JSON is rejected with
// bad_format (PNG and GIF too, since 1 Dec) and no react is written.
func TestCustomBadFormatRejected(t *testing.T) {
	e := newReactsEnv(t)
	for name, data := range map[string][]byte{
		"text":       []byte("hello, not an image"),
		"json":       []byte(`{"hello":"world"}`),
		"png":        pngOf(red, 8),
		"gif":        []byte("GIF89a......"),
		"html":       []byte(`<html><svg/></html>`),
		"broken svg": []byte(`<svg xmlns="http://www.w3.org/2000/svg"><rect>`),
	} {
		id := e.uploadReact("alice", data, "application/octet-stream")
		still := e.uploadReact("alice", pngOf(red, 4), "image/png")
		if code, out := e.custom("alice", proto.CustomReactRequest{MediaID: id, Name: "X", StillMediaID: still}); code != http.StatusUnprocessableEntity ||
			out.Status != proto.ReactStatusRejected || out.Error != proto.ReactErrBadFormat {
			t.Errorf("%s: %d %+v, want 422 rejected bad_format", name, code, out)
		}
	}
	var cat proto.ReactCatalogue
	e.getJSON("alice", "/reacts", &cat)
	for _, x := range cat.Reacts {
		if x.OwnerID != nil {
			t.Fatalf("a rejected file became a react: %+v", x)
		}
	}
}

// TestCustomOver10MBRefusedAtCreate: POST /media with purpose "react" refuses a size over 10 MB
// before any byte is sent; the same size without a purpose is still a plain attachment.
func TestCustomOver10MBRefusedAtCreate(t *testing.T) {
	e := newReactsEnv(t)
	for _, pair := range [][2]int{{proto.MaxReactBytes, appmedia.MaxReactSize}, {proto.MaxReactBytes, appreaction.MaxCustomBytes},
		{proto.MaxReactStillBytes, appreaction.MaxStillBytes}} {
		if pair[0] != pair[1] {
			t.Fatalf("the react limits disagree between proto and the use cases: %v", pair)
		}
	}
	size := proto.MaxReactBytes + 1
	sha := hexSum([]byte("whatever"))
	b, _ := json.Marshal(map[string]any{"size": size, "sha256": sha, "mime": "image/gif", "name": "big.gif", "purpose": "react"})
	if resp, body := e.do("alice", http.MethodPost, "/media", b, nil); resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("react over 10 MB = %d %s, want 413", resp.StatusCode, body)
	}
	b, _ = json.Marshal(map[string]any{"size": proto.MaxReactBytes, "sha256": sha, "mime": "image/gif", "name": "ok.gif", "purpose": "react"})
	if resp, _ := e.do("alice", http.MethodPost, "/media", b, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("react at exactly 10 MB = %d, want 200", resp.StatusCode)
	}
	b, _ = json.Marshal(map[string]any{"size": size, "sha256": hexSum([]byte("other")), "mime": "image/gif", "name": "a.gif"})
	if resp, _ := e.do("alice", http.MethodPost, "/media", b, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("attachment of the same size = %d, want 200", resp.StatusCode)
	}
	b, _ = json.Marshal(map[string]any{"size": 10, "sha256": sha, "mime": "image/gif", "name": "a.gif", "purpose": "sticker"})
	if resp, _ := e.do("alice", http.MethodPost, "/media", b, nil); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unknown purpose = %d, want 400", resp.StatusCode)
	}
}

// TestCustomSameShaSameOwnerDedupes: the same owner sending the same bytes again gets the same
// react back, and no second row is written.
func TestCustomSameShaSameOwnerDedupes(t *testing.T) {
	e := newReactsEnv(t)
	data := svgOf("red")
	first := e.ready("alice", e.svgReact("alice", data, "Red"))
	again := e.ready("alice", e.svgReact("alice", data, "Red again"))
	if again.ReactKey != first.ReactKey || again.Rev != 1 || again.React.Name != "Red" {
		t.Fatalf("again = %+v, want %s unchanged", again, first.ReactKey)
	}
	if n := countReacts(t, e, "alice"); n != 1 {
		t.Fatalf("alice has %d react rows, want 1", n)
	}
}

// TestCustomSameShaOtherOwnerNewReact: dedupe is per owner (Ruling R10): bob's same bytes are his
// own react.
func TestCustomSameShaOtherOwnerNewReact(t *testing.T) {
	e := newReactsEnv(t)
	data := svgOf("red")
	a := e.ready("alice", e.svgReact("alice", data, "Red"))
	b := e.ready("bob", e.svgReact("bob", data, "Red"))
	if a.ReactKey == b.ReactKey || b.React.OwnerID == nil || *b.React.OwnerID != "bob" {
		t.Fatalf("alice %+v, bob %+v; want two reacts", a, b)
	}
}

// TestReplaceBumpsRev: replacing my react keeps its key, adds rev + 1 with the new bytes, and the
// catalogue delta reports it.
func TestReplaceBumpsRev(t *testing.T) {
	e := newReactsEnv(t)
	first := e.ready("alice", e.svgReact("alice", svgOf("red"), "Red"))
	var cat proto.ReactCatalogue
	e.getJSON("alice", "/reacts", &cat)
	req := e.svgReact("alice", svgOf("green"), "Green")
	req.StillMediaID = e.uploadReact("alice", pngOf(color.RGBA{0, 255, 0, 255}, 4), "image/png")
	req.ReplacesKey = first.ReactKey
	out := e.ready("alice", req)
	if out.ReactKey != first.ReactKey || out.Rev != 2 || out.React.StaticPath != "media/"+req.StillMediaID || out.React.SHA256 == first.React.SHA256 {
		t.Fatalf("replace = %+v, want %s rev 2 with the new file", out, first.ReactKey)
	}
	var delta proto.ReactCatalogue
	e.getJSON("alice", "/reacts?since_rev="+strconv.FormatInt(cat.Rev, 10), &delta)
	if len(delta.Reacts) != 1 || delta.Reacts[0].ReactKey != first.ReactKey || delta.Reacts[0].Rev != 2 {
		t.Fatalf("delta = %+v, want %s at rev 2", delta.Reacts, first.ReactKey)
	}
}

// TestReplaceNotOwnerForbidden: only the owner may replace a react; a builtin is no one's.
func TestReplaceNotOwnerForbidden(t *testing.T) {
	e := newReactsEnv(t)
	alices := e.svgReact("alice", svgOf("red"), "Red")
	first := e.ready("alice", alices)
	bobs := e.svgReact("bob", svgOf("blue"), "Mine now")
	bobs.ReplacesKey = first.ReactKey
	if code, _ := e.custom("bob", bobs); code != http.StatusForbidden {
		t.Fatalf("bob replaces alice's = %d, want 403", code)
	}
	bobs.Name, bobs.ReplacesKey = "Like", "like"
	if code, _ := e.custom("bob", bobs); code != http.StatusForbidden {
		t.Fatalf("bob replaces a builtin = %d, want 403", code)
	}
	if code, _ := e.custom("bob", proto.CustomReactRequest{MediaID: alices.MediaID, Name: "x", StillMediaID: bobs.StillMediaID}); code != http.StatusNotFound {
		t.Fatalf("bob uses alice's upload = %d, want 404", code)
	}
	var one proto.CatalogueReact
	e.getJSON("alice", "/reacts/"+first.ReactKey, &one)
	if one.Rev != 1 || one.Name != "Red" {
		t.Fatalf("alice's react after the refusals = %+v", one)
	}
}

// TestDeleteHidesFromCatalogue: DELETE hides my react from a first catalogue fetch, a delta
// reports it deleted, and only the owner may delete.
func TestDeleteHidesFromCatalogue(t *testing.T) {
	e := newReactsEnv(t)
	r := e.ready("alice", e.svgReact("alice", svgOf("red"), "Red"))
	var before proto.ReactCatalogue
	e.getJSON("alice", "/reacts", &before)
	if resp, _ := e.do("bob", http.MethodDelete, "/reacts/"+r.ReactKey, nil, nil); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bob deletes = %d, want 403", resp.StatusCode)
	}
	if resp, _ := e.do("alice", http.MethodDelete, "/reacts/"+r.ReactKey, nil, nil); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete = %d, want 204", resp.StatusCode)
	}
	var first proto.ReactCatalogue
	e.getJSON("alice", "/reacts", &first)
	for _, x := range first.Reacts {
		if x.ReactKey == r.ReactKey {
			t.Fatalf("deleted react listed: %+v", x)
		}
	}
	var delta proto.ReactCatalogue
	e.getJSON("alice", "/reacts?since_rev="+strconv.FormatInt(before.Rev, 10), &delta)
	if len(delta.Reacts) != 1 || !delta.Reacts[0].Deleted {
		t.Fatalf("delta = %+v, want %s deleted", delta.Reacts, r.ReactKey)
	}
	var one proto.CatalogueReact
	e.getJSON("alice", "/reacts/"+r.ReactKey, &one)
	if !one.Deleted || one.StaticPath != r.React.StaticPath {
		t.Fatalf("by key = %+v, want deleted with the same still", one)
	}
}

// TestMediaReadableByChatMemberOfReactUser: a custom react's file can be downloaded by a member of
// a conversation where it is used, and by no one else.
func TestMediaReadableByChatMemberOfReactUser(t *testing.T) {
	e := newReactsEnv(t)
	req := e.svgReact("alice", svgOf("red"), "Flash")
	id := req.MediaID
	r := e.ready("alice", req)
	still := r.React.StaticPath
	for _, path := range []string{"/media/" + id, "/" + still} {
		if resp, _ := e.do("bob", http.MethodGet, path, nil, nil); resp.StatusCode != http.StatusNotFound {
			t.Fatalf("bob GET %s before any use = %d, want 404", path, resp.StatusCode)
		}
	}
	// alice reacts with it on a message in conv 1 (alice, bob); conv 1 has no carol.
	if _, _, err := postgres.NewMessages(e.st).Append(context.Background(), chat.NewMessage{ConvID: 1, ServerID: 1, Epoch: 1,
		Partition: conversation.PartitionOf(1), SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "r-1", Body: "hi"}); err != nil {
		t.Fatal(err)
	}
	actor := reaction.Actor{User: "alice", Device: "phone"}
	item := reaction.Item{ClientReactID: "use-custom-react", ServerID: 1, ReactKey: r.ReactKey, Op: reaction.OpAdd}
	outcome, err := postgres.NewFrames(e.st).ApplyMessage(context.Background(), actor, 1, item.ServerID, []reaction.Item{item})
	if err != nil || len(outcome.Ops) != 1 || outcome.Ops[0].Seq <= 0 {
		t.Fatalf("add custom reaction: %+v, %v", outcome, err)
	}
	for _, path := range []string{"/media/" + id, "/" + still} {
		if resp, _ := e.do("bob", http.MethodGet, path, nil, nil); resp.StatusCode != http.StatusOK {
			t.Fatalf("bob GET %s = %d, want 200", path, resp.StatusCode)
		}
		if resp, _ := e.do("carol", http.MethodGet, path, nil, nil); resp.StatusCode != http.StatusNotFound {
			t.Fatalf("carol GET %s = %d, want 404", path, resp.StatusCode)
		}
	}
}

// sqlConn is a direct connection to the test database (no reset), closed with the test.
func sqlConn(t *testing.T) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close(context.Background()) })
	return conn
}

func countReacts(t *testing.T, e *mediaEnv, owner string) int {
	t.Helper()
	var n int
	if err := sqlConn(t).QueryRow(context.Background(), `SELECT count(*) FROM reacts WHERE owner_id = $1`, owner).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
