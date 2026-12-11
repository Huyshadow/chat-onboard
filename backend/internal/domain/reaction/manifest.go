// Package reaction is the react catalogue's vocabulary (ZL-M9 RC-3): one Asset is one version of
// one react (like, heart, ...), and the manifest is the trusted file `chat reacts load` reads.
package reaction

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"

	"github.com/google/uuid"
)

// PartNames are the files one react version can have, in the order they are listed. idle is the
// picture shown before anything happens (PNG or WebP) and is required for a published react; the
// others are Lottie JSON animations.
var PartNames = []string{"idle", "hover", "center", "around", "effect", "activate"}

// MaxPartBytes caps one part (10 MB; the wire twin is proto.MaxReactBytes).
const MaxPartBytes = 10 << 20

// Part is one file of a react version. File is relative to the manifest's directory. MediaID is
// the media row that holds the bytes: derived from the sha256, so the same bytes always get the
// same id (the loader may swap in an existing row's id when one is already there).
type Part struct {
	File    string
	SHA256  string
	Bytes   int64
	MediaID uuid.UUID
}

// Mime is the media type of the part's file, from its extension (ParseManifest checks it).
func (p Part) Mime() string {
	switch strings.ToLower(path.Ext(p.File)) {
	case ".webp":
		return "image/webp"
	case ".png":
		return "image/png"
	}
	return "application/json"
}

// PartsHash is the react's content_sha256 when it has parts: the sha256 (hex) of the lines
// "<part>:<sha256>\n", sorted by part name.
func PartsHash(parts map[string]Part) string {
	names := make([]string, 0, len(parts))
	for n := range parts {
		names = append(names, n)
	}
	sort.Strings(names)
	h := sha256.New()
	for _, n := range names {
		fmt.Fprintf(h, "%s:%s\n", n, parts[n].SHA256)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// partMediaSpace makes media ids from sha256: the same bytes get the same id on every load.
var partMediaSpace = uuid.MustParse("6f1c2a52-7d0e-4b36-9a41-3e5d8c07b1aa")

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
	// Parts are the react's files by part name (empty for a legacy asset). When present,
	// ParseManifest derives Renderer and SHA256 from them; the loader derives the paths from the
	// media ids it ends up with.
	Parts map[string]Part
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

	Parts map[string]partEntry `json:"parts"`
}

type partEntry struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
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
		parts, err := parseParts(e.Parts, e.Retired, bad)
		if err != nil {
			return nil, err
		}
		// An entry with parts gets renderer, paths and hash from them, so the legacy fields are
		// then optional (checked only if given). Without parts the entry is a legacy one: only a
		// retired react may be, because a published react needs its idle picture.
		legacy := len(parts) == 0
		if legacy && !e.Retired {
			return nil, bad("parts.idle", "is required")
		}
		switch {
		case e.Key == "":
			return nil, bad("key", "is empty")
		case e.Version < 1:
			return nil, bad("version", "is %d, want 1 or more", e.Version)
		case e.DisplayName == "":
			return nil, bad("display_name", "is empty")
		case e.Renderer != "svg" && e.Renderer != "dotlottie" && !(e.Renderer == "" && !legacy):
			return nil, bad("renderer", "is %q, want svg or dotlottie", e.Renderer)
		case !relative(e.StaticPath) && !(e.StaticPath == "" && !legacy):
			return nil, bad("static_path", "%q must be a relative path, not a URL", e.StaticPath)
		case e.AnimationPath != "" && !relative(e.AnimationPath):
			return nil, bad("animation_path", "%q must be a relative path, not a URL", e.AnimationPath)
		case !isSHA256(e.SHA256) && !(e.SHA256 == "" && !legacy):
			return nil, bad("sha256", "%q is not 64 hex characters", e.SHA256)
		case e.DurationMs < 0:
			return nil, bad("duration_ms", "is %d, want 0 (none) or more", e.DurationMs)
		}
		p := pair{e.Key, e.Version}
		if first, dup := seen[p]; dup {
			return nil, bad("version", "key %q version %d already appears at reacts[%d]", e.Key, e.Version, first)
		}
		seen[p] = i
		a := Asset{ID: id, Key: e.Key, Version: e.Version, DisplayName: e.DisplayName,
			Renderer: e.Renderer, StaticPath: e.StaticPath, AnimationPath: e.AnimationPath,
			SHA256: e.SHA256, DurationMs: e.DurationMs, Retired: e.Retired}
		if !legacy {
			a.Parts = parts
			a.Renderer, a.SHA256 = "png", PartsHash(parts)
			a.StaticPath, a.AnimationPath = "", ""
			for n := range parts {
				if n != "idle" {
					a.Renderer = "lottie"
				}
			}
		}
		out = append(out, a)
	}
	return out, nil
}

// parseParts checks the parts of one entry: only known names, a relative file with the right
// extension (idle is a PNG or WebP, the rest Lottie JSON), a sha256, a size in 1..MaxPartBytes,
// and idle present (unless retired). An entry with no parts at all returns an empty map and no error.
func parseParts(in map[string]partEntry, retired bool, bad func(field, format string, args ...any) error) (map[string]Part, error) {
	if len(in) == 0 {
		return nil, nil
	}
	names := make([]string, 0, len(in))
	for n := range in {
		names = append(names, n)
	}
	sort.Strings(names)
	known := map[string]bool{}
	for _, n := range PartNames {
		known[n] = true
	}
	out := make(map[string]Part, len(in))
	for _, n := range names {
		if !known[n] {
			return nil, bad("parts", "%q is not a part", n)
		}
		e := in[n]
		field := "parts." + n
		clean := path.Clean(e.File)
		if !relative(e.File) || clean == ".." || strings.HasPrefix(clean, "../") {
			return nil, bad(field+".file", "%q must be a relative path inside the manifest's directory", e.File)
		}
		ext := strings.ToLower(path.Ext(e.File))
		if n == "idle" && ext != ".png" && ext != ".webp" {
			return nil, bad(field+".file", "%q must be a .png or .webp", e.File)
		}
		if n != "idle" && ext != ".json" {
			return nil, bad(field+".file", "%q must be a Lottie .json", e.File)
		}
		if !isSHA256(e.SHA256) {
			return nil, bad(field+".sha256", "%q is not 64 hex characters", e.SHA256)
		}
		if e.Bytes < 1 || e.Bytes > MaxPartBytes {
			return nil, bad(field+".bytes", "is %d, want 1 to %d", e.Bytes, MaxPartBytes)
		}
		out[n] = Part{File: e.File, SHA256: e.SHA256, Bytes: e.Bytes,
			MediaID: uuid.NewSHA1(partMediaSpace, []byte(e.SHA256))}
	}
	if _, ok := out["idle"]; !ok && !retired {
		return nil, bad("parts.idle", "is required")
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
