package reaction

import (
	"fmt"
	"strings"
	"testing"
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
