package reaction

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
)

const goodSHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// entry builds one manifest entry, with every field valid unless over replaces it. over maps a
// JSON field name to its raw JSON value, so a test can also pass a wrong type or a bad value.
func entry(over map[string]string) string {
	f := map[string]string{
		"id":           `"00000000-0000-7000-8000-0000000000a1"`,
		"key":          `"fire"`,
		"version":      `1`,
		"display_name": `"Fire"`,
		"renderer":     `"svg"`,
		"static_path":  `"reacts/fire/1.svg"`,
		"sha256":       `"` + goodSHA + `"`,
		"parts":        `{"idle":{"file":"fire/idle.webp","sha256":"` + goodSHA + `","bytes":10}}`,
	}
	for k, v := range over {
		f[k] = v
	}
	var parts []string
	for k, v := range f {
		parts = append(parts, fmt.Sprintf("%q:%s", k, v))
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func manifest(entries ...string) []byte {
	return []byte(`{"reacts":[` + strings.Join(entries, ",") + `]}`)
}

// TestParseManifestRejects: the manifest is trusted input, but a typo in it would publish a broken
// asset to every client, so each rule fails loudly and names the offending field.
func TestParseManifestRejects(t *testing.T) {
	tests := []struct {
		name  string
		input []byte
		field string
	}{
		{"absolute URL path", manifest(entry(map[string]string{"static_path": `"https://x/y.svg"`})), "static_path"},
		{"absolute URL animation", manifest(entry(map[string]string{"animation_path": `"http://x/y.lottie"`})), "animation_path"},
		{"rooted path", manifest(entry(map[string]string{"static_path": `"/etc/y.svg"`})), "static_path"},
		{"renderer gif", manifest(entry(map[string]string{"renderer": `"gif"`})), "renderer"},
		{"version 0", manifest(entry(map[string]string{"version": `0`})), "version"},
		{"empty key", manifest(entry(map[string]string{"key": `""`})), "key"},
		{"empty display name", manifest(entry(map[string]string{"display_name": `""`})), "display_name"},
		{"bad id", manifest(entry(map[string]string{"id": `"nope"`})), "id"},
		{"short sha256", manifest(entry(map[string]string{"sha256": `"abcd"`})), "sha256"},
		{"non-hex sha256", manifest(entry(map[string]string{"sha256": `"` + strings.Repeat("z", 64) + `"`})), "sha256"},
		{"negative duration", manifest(entry(map[string]string{"duration_ms": `-5`})), "duration_ms"},
		{"duplicate key and version",
			manifest(entry(nil), entry(map[string]string{"id": `"00000000-0000-7000-8000-0000000000a2"`})), "version"},
		{"not json", []byte(`{`), "manifest"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ParseManifest(tt.input)
			if err == nil {
				t.Fatalf("ParseManifest accepted %s, got %+v", tt.input, got)
			}
			if !strings.Contains(err.Error(), tt.field) {
				t.Fatalf("error %q does not name field %q", err, tt.field)
			}
		})
	}
}

// TestParseManifestAccepts: a minimal valid manifest becomes one Asset with the given fields.
func TestParseManifestAccepts(t *testing.T) {
	got, err := ParseManifest(manifest(entry(map[string]string{
		"renderer": `"dotlottie"`, "animation_path": `"reacts/fire/1.lottie"`, "duration_ms": `900`, "retired": `true`,
		"parts": `{}`, // a legacy entry: no parts, so the path fields are the truth
	})))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("got %d assets, want 1", len(got))
	}
	a := got[0]
	if a.ID.String() != "00000000-0000-7000-8000-0000000000a1" || a.Key != "fire" || a.Version != 1 ||
		a.DisplayName != "Fire" || a.Renderer != "dotlottie" || a.StaticPath != "reacts/fire/1.svg" ||
		a.AnimationPath != "reacts/fire/1.lottie" || a.SHA256 != goodSHA || a.DurationMs != 900 || !a.Retired {
		t.Fatalf("asset = %+v", a)
	}
}

// TestParseManifestMinimal: animation_path, duration_ms and retired are optional.
func TestParseManifestMinimal(t *testing.T) {
	got, err := ParseManifest(manifest(entry(nil)))
	if err != nil {
		t.Fatal(err)
	}
	if a := got[0]; a.AnimationPath != "" || a.DurationMs != 0 || a.Retired {
		t.Fatalf("optional fields not zero: %+v", a)
	}
}

// TestParseManifestParts: the parts of an entry are checked one by one, and an entry with parts
// takes its renderer and hash from them.
func TestParseManifestParts(t *testing.T) {
	part := func(file string) string {
		return `{"file":"` + file + `","sha256":"` + goodSHA + `","bytes":10}`
	}
	reject := []struct {
		name, parts, want string
	}{
		{"unknown part", `{"idle":` + part("a.png") + `,"sparkle":` + part("b.json") + `}`, `reacts[0].parts: "sparkle" is not a part`},
		{"missing idle", `{"center":` + part("b.json") + `}`, "reacts[0].parts.idle: is required"},
		{"bad sha256", `{"idle":` + part("a.png") + `,"hover":{"file":"h.json","sha256":"abc","bytes":5}}`, "reacts[0].parts.hover.sha256"},
		{"idle is Lottie", `{"idle":` + part("a.json") + `}`, "reacts[0].parts.idle.file"},
		{"center is a picture", `{"idle":` + part("a.png") + `,"center":` + part("c.png") + `}`, "reacts[0].parts.center.file"},
		{"escaping file", `{"idle":` + part("../a.png") + `}`, "reacts[0].parts.idle.file"},
		{"absolute file", `{"idle":` + part("/etc/a.png") + `}`, "reacts[0].parts.idle.file"},
		{"zero bytes", `{"idle":{"file":"a.png","sha256":"` + goodSHA + `","bytes":0}}`, "reacts[0].parts.idle.bytes"},
		{"over 10 MB", `{"idle":{"file":"a.png","sha256":"` + goodSHA + `","bytes":10485761}}`, "reacts[0].parts.idle.bytes"},
	}
	for _, tt := range reject {
		t.Run(tt.name, func(t *testing.T) {
			_, err := ParseManifest(manifest(entry(map[string]string{"parts": tt.parts})))
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("err = %v, want one containing %q", err, tt.want)
			}
		})
	}
	// Published with no parts at all is the same "idle is required".
	if _, err := ParseManifest(manifest(entry(map[string]string{"parts": `{}`}))); err == nil ||
		!strings.Contains(err.Error(), "reacts[0].parts.idle: is required") {
		t.Fatalf("no parts, published: err = %v", err)
	}

	// Only idle: png renderer, no animation. Plus center: lottie. The hash is PartsHash either way.
	got, err := ParseManifest(manifest(entry(map[string]string{
		"renderer": `""`, "static_path": `""`, "sha256": `""`,
		"parts": `{"idle":` + part("fire/idle.png") + `,"center":` + part("fire/center.json") + `}`})))
	if err != nil {
		t.Fatal(err)
	}
	a := got[0]
	if a.Renderer != "lottie" || a.SHA256 != PartsHash(a.Parts) || len(a.Parts) != 2 {
		t.Fatalf("asset = %+v", a)
	}
	if p := a.Parts["idle"]; p.File != "fire/idle.png" || p.Bytes != 10 || p.MediaID == (uuid.UUID{}) || p.Mime() != "image/png" {
		t.Fatalf("idle = %+v", p)
	}
	if a.Parts["center"].Mime() != "application/json" {
		t.Fatalf("center mime = %q", a.Parts["center"].Mime())
	}
	got, err = ParseManifest(manifest(entry(nil)))
	if err != nil || got[0].Renderer != "png" {
		t.Fatalf("idle only: %+v, %v", got, err)
	}
	if got[0].Parts["idle"].Mime() != "image/webp" {
		t.Fatalf("idle = %+v", got[0].Parts["idle"])
	}
}

// TestPartsHash: the hash is the sha256 of the sorted lines "<part>:<sha256>\n".
func TestPartsHash(t *testing.T) {
	sum := sha256.Sum256([]byte("center:b\nidle:a\n"))
	want := hex.EncodeToString(sum[:])
	if got := PartsHash(map[string]Part{"idle": {SHA256: "a"}, "center": {SHA256: "b"}}); got != want {
		t.Fatalf("PartsHash = %s, want %s", got, want)
	}
}

// TestPartMediaIDFollowsBytes: the same bytes get the same media id in two entries.
func TestPartMediaIDFollowsBytes(t *testing.T) {
	got, err := ParseManifest(manifest(entry(nil), entry(map[string]string{
		"key": `"fire2"`, "id": `"00000000-0000-7000-8000-0000000000a2"`})))
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Parts["idle"].MediaID != got[1].Parts["idle"].MediaID {
		t.Fatal("same sha256, different media ids")
	}
}
