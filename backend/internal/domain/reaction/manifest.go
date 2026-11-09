// Package reaction is the react catalogue's vocabulary (ZL-M9 RC-3): one Asset is one version of
// one react (like, heart, ...), and the manifest is the trusted file `chat reacts load` reads.
package reaction

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"

	"github.com/google/uuid"
)

// Asset is one version of one react. A react changes by getting a new version, never by editing
// the old one, because messages already sent keep pointing at the asset they were sent with: the
// old version is Retired (it stays readable, but no new reaction may name it).
//
// Paths are relative to the asset root the client is configured with, never URLs.
type Asset struct {
	ID            uuid.UUID
	Key           string
	Version       int
	DisplayName   string
	Renderer      string // "svg" or "dotlottie"
	StaticPath    string
	AnimationPath string // "" = none
	SHA256        string // hex of the asset bytes; clients verify what they download
	DurationMs    int    // 0 = none
	Retired       bool
}

// scheme matches a leading "https:", "data:" and so on. It is the same rule the reacts table
// CHECKs (static_path !~ '^[a-z]+:'), applied case-insensitively because a URL scheme is.
var scheme = regexp.MustCompile(`^(?i:[a-z][a-z0-9+.-]*:)`)

// manifestEntry is the JSON shape of one react in the manifest.
type manifestEntry struct {
	ID            string `json:"id"`
	Key           string `json:"key"`
	Version       int    `json:"version"`
	DisplayName   string `json:"display_name"`
	Renderer      string `json:"renderer"`
	StaticPath    string `json:"static_path"`
	AnimationPath string `json:"animation_path"`
	SHA256        string `json:"sha256"`
	DurationMs    int    `json:"duration_ms"`
	Retired       bool   `json:"retired"`
}

// ParseManifest reads {"reacts":[{...}]} and checks every entry. The manifest is trusted input
// (an operator wrote it), but one typo would publish a broken asset to every client, so each rule
// fails with the entry's index and the field at fault, e.g. `reacts[2].renderer: ...`.
func ParseManifest(b []byte) ([]Asset, error) {
	var m struct {
		Reacts []manifestEntry `json:"reacts"`
	}
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, fmt.Errorf("manifest: %w", err)
	}
	type pair struct {
		key     string
		version int
	}
	seen := map[pair]int{}
	out := make([]Asset, 0, len(m.Reacts))
	for i, e := range m.Reacts {
		bad := func(field, format string, args ...any) error {
			return fmt.Errorf("reacts[%d].%s: %s", i, field, fmt.Sprintf(format, args...))
		}
		id, err := uuid.Parse(e.ID)
		if err != nil {
			return nil, bad("id", "%q is not a UUID", e.ID)
		}
		switch {
		case e.Key == "":
			return nil, bad("key", "is empty")
		case e.Version < 1:
			return nil, bad("version", "is %d, want 1 or more", e.Version)
		case e.DisplayName == "":
			return nil, bad("display_name", "is empty")
		case e.Renderer != "svg" && e.Renderer != "dotlottie":
			return nil, bad("renderer", "is %q, want svg or dotlottie", e.Renderer)
		case !relative(e.StaticPath):
			return nil, bad("static_path", "%q must be a relative path, not a URL", e.StaticPath)
		case e.AnimationPath != "" && !relative(e.AnimationPath):
			return nil, bad("animation_path", "%q must be a relative path, not a URL", e.AnimationPath)
		case !isSHA256(e.SHA256):
			return nil, bad("sha256", "%q is not 64 hex characters", e.SHA256)
		case e.DurationMs < 0:
			return nil, bad("duration_ms", "is %d, want 0 (none) or more", e.DurationMs)
		}
		p := pair{e.Key, e.Version}
		if first, dup := seen[p]; dup {
			return nil, bad("version", "key %q version %d already appears at reacts[%d]", e.Key, e.Version, first)
		}
		seen[p] = i
		out = append(out, Asset{ID: id, Key: e.Key, Version: e.Version, DisplayName: e.DisplayName,
			Renderer: e.Renderer, StaticPath: e.StaticPath, AnimationPath: e.AnimationPath,
			SHA256: e.SHA256, DurationMs: e.DurationMs, Retired: e.Retired})
	}
	return out, nil
}

// relative reports whether p is a non-empty path under the asset root: no scheme, not rooted.
func relative(p string) bool {
	return p != "" && p[0] != '/' && !scheme.MatchString(p)
}

func isSHA256(s string) bool {
	b, err := hex.DecodeString(s)
	return err == nil && len(b) == 32
}
