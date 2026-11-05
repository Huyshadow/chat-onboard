package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// A dropped/renamed state or key-file field must fail before filesystem extraction.
func TestLegacyClientFileContracts(t *testing.T) {
	for _, name := range []string{"client-state.json", "client-keys.json"} {
		t.Run(name, func(t *testing.T) {
			fixture, err := os.ReadFile(filepath.Join("../../docs/qa/fixtures/clean-architecture", name))
			if err != nil {
				t.Fatal(err)
			}
			var encoded []byte
			if name == "client-state.json" {
				path := filepath.Join(t.TempDir(), name)
				if err := os.WriteFile(path, fixture, 0600); err != nil {
					t.Fatal(err)
				}
				st, err := LoadState(path)
				if err != nil {
					t.Fatal(err)
				}
				if err := st.SaveLazy(); err != nil {
					t.Fatal(err)
				}
				encoded, err = os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				var keys keyFile
				if err := json.Unmarshal(fixture, &keys); err != nil {
					t.Fatal(err)
				}
				encoded, err = json.Marshal(keys)
				if err != nil {
					t.Fatal(err)
				}
			}
			var want, got any
			if err := json.Unmarshal(fixture, &want); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(encoded, &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("file fields changed:\ngot %s\nwant %s", encoded, fixture)
			}
		})
	}
}
