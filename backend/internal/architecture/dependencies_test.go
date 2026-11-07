// Package architecture checks production imports without loading fixture packages.
package architecture

import (
	"encoding/json"
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// These fixtures name the regressions this checker must reject. Keeping them under
// testdata lets us parse invalid dependencies without compiling them into the binary.
func TestDependencyCheckerRejectsForbiddenFixtures(t *testing.T) {
	for _, name := range []string{"domain-postgres", "application-proto", "application-contract", "application-sibling", "application-sdk", "unit-cross", "client-to-core", "tools-to-core", "platform-redis", "server-crypto"} {
		t.Run(name, func(t *testing.T) {
			fixture := name
			if name == "application-proto" {
				fixture = "application-contract"
			}
			graph, err := readGraph("testdata/" + fixture)
			if err != nil {
				t.Fatal(err)
			}
			if got := violations(graph, nil); len(got) == 0 {
				t.Fatal("forbidden dependency was accepted")
			}
		})
	}
}

func TestDependencyCheckerAcceptsAllowedFixture(t *testing.T) {
	graph, err := readGraph("testdata/allowed")
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range violations(graph, nil) {
		t.Error(issue)
	}
}

func TestLayerDependencies(t *testing.T) {
	graph, err := readGraph("../..")
	if err != nil {
		t.Fatal(err)
	}
	legacy, err := readAllowances("legacy.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range violations(graph, legacy) {
		t.Error(issue)
	}
}

func TestServerCannotImportClientCrypto(t *testing.T) {
	graph, err := readGraph("../..")
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range serverCryptoViolations(graph) {
		t.Error(issue)
	}
	fixture, err := readGraph("testdata/server-crypto")
	if err != nil {
		t.Fatal(err)
	}
	if len(serverCryptoViolations(fixture)) == 0 {
		t.Fatal("server crypto fixture was accepted")
	}
}

func TestLegacyAllowanceCannotGrow(t *testing.T) {
	current, err := readAllowances("legacy.json")
	if err != nil {
		t.Fatal(err)
	}
	ceiling, err := readAllowances("testdata/legacy-ceiling.json")
	if err != nil {
		t.Fatal(err)
	}
	for edge, task := range current {
		if ceiling[edge] != task {
			t.Errorf("new or reassigned legacy allowance: %s (task %d)", edge, task)
		}
	}
}

// TestNoKafkaInProductionImports (Kafka removal): direct delivery is the only path, so no
// production package may import the Kafka client or the packages that existed only for Kafka and
// the stats counter, and those packages must be gone from the tree.
func TestNoKafkaInProductionImports(t *testing.T) {
	graph, err := readGraph("../..")
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range kafkaViolations(graph) {
		t.Error(issue)
	}
}

// TestGoModHasNoKafkaClient: nothing imports the Kafka client any more, so go mod tidy must have
// dropped it from go.mod (and no one may add it back).
func TestGoModHasNoKafkaClient(t *testing.T) {
	data, err := os.ReadFile("../../go.mod")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "franz-go") {
		t.Error("go.mod still requires franz-go; run go mod tidy")
	}
}

// removedPackages are the packages deleted with Kafka; none may exist or be imported again.
var removedPackages = []string{"internal/bus", "internal/stats", "internal/adapter/kafka", "internal/domain/stats"}

func kafkaViolations(graph importGraph) []string {
	var issues []string
	for pkg, imports := range graph {
		for _, gone := range removedPackages {
			if within(pkg, gone) {
				issues = append(issues, "removed package still present: "+pkg)
			}
		}
		for imp := range imports {
			bad := strings.HasPrefix(imp, "github.com/twmb/franz-go/")
			for _, gone := range removedPackages {
				bad = bad || (strings.HasPrefix(imp, module) && within(strings.TrimPrefix(imp, module), gone))
			}
			if bad {
				issues = append(issues, "kafka dependency: "+pkg+" -> "+imp)
			}
		}
	}
	sort.Strings(issues)
	return issues
}

const module = "github.com/huydang/backend/"

type importGraph map[string]map[string]bool
type allowance struct {
	Package string `json:"package"`
	Import  string `json:"import"`
	Task    int    `json:"task"`
}

// Parse every production file, including alternate build-tag implementations.
// Tests may compose all layers; testdata fixtures must never enter the real graph.
func readGraph(root string) (importGraph, error) {
	graph := importGraph{}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if path != root && (strings.HasPrefix(entry.Name(), ".") || entry.Name() == "testdata" || entry.Name() == "vendor" || entry.Name() == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, filepath.Dir(path))
		if err != nil {
			return err
		}
		pkg := filepath.ToSlash(rel)
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		if graph[pkg] == nil {
			graph[pkg] = map[string]bool{}
		}
		for _, spec := range file.Imports {
			imp, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				return err
			}
			graph[pkg][imp] = true
		}
		return nil
	})
	return graph, err
}

func readAllowances(path string) (map[string]int, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var rows []allowance
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&rows); err != nil {
		return nil, err
	}
	out := map[string]int{}
	for _, row := range rows {
		edge := row.Package + " -> " + row.Import
		if row.Task < 100 || row.Task > 116 || row.Package == "" || row.Import == "" || out[edge] != 0 {
			return nil, fmt.Errorf("invalid or duplicate legacy edge: %+v", row)
		}
		out[edge] = row.Task
	}
	return out, nil
}

func within(path, parent string) bool { return path == parent || strings.HasPrefix(path, parent+"/") }
func standard(imp string) bool        { return !strings.Contains(strings.Split(imp, "/")[0], ".") }

type place struct{ Unit, Layer string }

func classify(pkg string) place {
	for _, layer := range []string{"domain", "contract", "platform", "testenv", "tools"} {
		if within(pkg, "internal/"+layer) {
			return place{"", layer}
		}
	}
	if within(pkg, "cmd") {
		return place{"", "cmd"}
	}
	if within(pkg, "migrations") {
		return place{"", "migrations"}
	}
	for _, unit := range []string{"core", "cs", "client"} {
		for _, layer := range []string{"application", "adapters"} {
			if within(pkg, "internal/"+unit+"/"+layer) {
				return place{unit, layer}
			}
		}
	}
	return place{"", "legacy"}
}

// The matrix is explicit; only legacy packages may use recorded exceptions.
func permitted(pkg, imp string) bool {
	src := classify(pkg)
	local := strings.HasPrefix(imp, module)
	dst := strings.TrimPrefix(imp, module)
	target := classify(dst)
	if local && target.Layer == "testenv" && src.Layer != "testenv" {
		return false
	}
	if standard(imp) {
		return imp != "C"
	}
	switch src.Layer {
	case "cmd", "testenv":
		return true
	case "legacy":
		return legacyBridge(pkg, imp)
	case "domain":
		return local && target.Layer == "domain"
	case "contract":
		return local && target.Layer == "contract"
	case "platform":
		return (local && target.Layer == "contract") || imp == "github.com/google/uuid"
	case "application":
		return (local && (target.Layer == "domain" || dst == "internal/platform/breaker" || dst == "internal/platform/ring" || dst == pkg)) || imp == "github.com/google/uuid" || imp == "golang.org/x/sync/singleflight"
	case "adapters":
		return !local || target.Layer == "domain" || target.Layer == "contract" || target.Layer == "platform" || (target.Unit == src.Unit && (target.Layer == "application" || target.Layer == "adapters")) || (src.Unit == "core" && target.Layer == "migrations")
	case "tools":
		return !local || target.Unit == "client" || target.Layer == "domain" || target.Layer == "contract" || target.Layer == "platform"
	default:
		return false
	}
}

func layered(pkg string) bool { return classify(pkg).Layer != "legacy" }

func violations(graph importGraph, legacy map[string]int) []string {
	var issues []string
	for pkg, imports := range graph {
		for imp := range imports {
			if permitted(pkg, imp) {
				continue
			}
			edge := pkg + " -> " + imp
			if !layered(pkg) && (legacy[edge] != 0 || legacyBridge(pkg, imp)) {
				continue
			}
			issues = append(issues, "forbidden dependency: "+edge)
		}
	}
	issues = append(issues, serverCryptoViolations(graph)...)
	sort.Strings(issues)
	return issues
}

func serverRoot(pkg string) bool {
	for _, root := range []string{"internal/router", "internal/sequencer", "internal/fanout", "internal/relay", "internal/members", "internal/inbox"} {
		if within(pkg, root) {
			return true
		}
	}
	return within(pkg, "internal/core") || within(pkg, "internal/cs/application") || within(pkg, "internal/cs/adapters")
}

// Walk transitively: a wrapper around clientcrypto is still a crypto dependency.
// cmd/chat composes both CLI and server roles, so it is not a server root itself.
func serverCryptoViolations(graph importGraph) []string {
	var issues []string
	for root := range graph {
		if !serverRoot(root) {
			continue
		}
		seen := map[string]bool{}
		var visit func(string, []string)
		visit = func(pkg string, path []string) {
			if seen[pkg] {
				return
			}
			seen[pkg] = true
			for imp := range graph[pkg] {
				dst := strings.TrimPrefix(imp, module)
				if !strings.HasPrefix(imp, module) {
					continue
				}
				next := append(append([]string{}, path...), dst)
				if within(dst, "internal/e2ee") || within(dst, "internal/client/adapters/e2ee") || within(dst, "internal/client/adapters/cryptosession") {
					issues = append(issues, "server imports client crypto: "+strings.Join(next, " -> "))
				} else {
					visit(dst, next)
				}
			}
		}
		visit(root, []string{root})
	}
	sort.Strings(issues)
	return issues
}

// Legacy wrappers are outer migration adapters. They must be able to delegate
// inward without adding an exception, while new inner layers stay strict.
func TestLegacyBridgesCanDependOnMigratedLayers(t *testing.T) {
	for _, dst := range []string{"domain/chat", "core/application/chat", "core/adapters/postgres", "client/application", "platform/ring", "contract/proto"} {
		graph := importGraph{"internal/router": {module + "internal/" + dst: true}}
		if issues := violations(graph, nil); len(issues) != 0 {
			t.Errorf("legacy inward bridge %s: %v", dst, issues)
		}
	}
}

func legacyBridge(pkg, imp string) bool {
	if classify(pkg).Layer != "legacy" || !strings.HasPrefix(imp, module) {
		return false
	}
	target := classify(strings.TrimPrefix(imp, module))
	return target.Unit != "" || target.Layer == "domain" || target.Layer == "contract" || target.Layer == "platform" || target.Layer == "tools"
}

// TestOwnershipHasNoBackendImports (R4): the ownership policy (fair share, hand-off cooldown,
// fencing decisions) lives in core/application/chat and reaches Redis or etcd only through the
// LeaseBackend and PeerDirectory ports. If it ever imports a client library, the policy is no
// longer testable against a fake backend and the layer rule is a dead letter.
func TestOwnershipHasNoBackendImports(t *testing.T) {
	graph, err := readGraph("../..")
	if err != nil {
		t.Fatal(err)
	}
	imports, ok := graph["internal/core/application/chat"]
	if !ok || len(imports) == 0 {
		t.Fatal("graph has no imports for core/application/chat: the check would pass vacuously")
	}
	for imp := range imports {
		if strings.Contains(imp, "go-redis") || strings.Contains(imp, "etcd") || imp == "net/http" {
			t.Errorf("core/application/chat imports %s; ownership must stay behind its ports", imp)
		}
	}
}

// TestTCPAdapterHasNoSDK (R8): the TCP adapter speaks frames and calls ports. It reaches Redis only
// through the Presence and Subscriber ports that cs/adapters/redis implements, so go-redis types
// cannot leak into sessions or the delivery path. The layer matrix lets any adapter import an SDK;
// this pins the one place where that would undo the split.
func TestTCPAdapterHasNoSDK(t *testing.T) {
	graph, err := readGraph("../..")
	if err != nil {
		t.Fatal(err)
	}
	imports, ok := graph["internal/cs/adapters/tcp"]
	if !ok || len(imports) == 0 {
		t.Fatal("graph has no imports for cs/adapters/tcp: the check would pass vacuously")
	}
	for imp := range imports {
		if strings.HasPrefix(imp, "github.com/redis/go-redis") {
			t.Errorf("cs/adapters/tcp imports %s; Redis belongs to cs/adapters/redis", imp)
		}
	}
}
