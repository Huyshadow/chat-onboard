package metrics

// A hand-written Prometheus text exporter over expvar (reaction observability). The metrics stay
// stdlib expvar, served as JSON on /debug/vars; /metrics renders the same variables in the
// Prometheus text format (version 0.0.4) so a local Prometheus can scrape them. There is no
// client library on purpose: the format is a few line shapes, and this repo adds no dependency.
//
// Mapping (everything else, such as memstats and cmdline, is skipped silently):
//
//	expvar.Int / Float            name value                          (TYPE gauge)
//	expvar.Map of numbers         name{key="k"} v                     (TYPE gauge)
//	HistSnapshot (Histogram)      name_bucket{le="N"} (cumulative), name_sum (ms), name_count
//	expvar.Func → map of numbers  name_<key> v                        (TYPE gauge)

import (
	"expvar"
	"fmt"
	"net/http"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

// Handler serves every numeric expvar in the Prometheus text format. Families and labels are
// written in sorted order, so two scrapes of an idle process differ only in values that moved.
func Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		var b strings.Builder
		expvar.Do(func(kv expvar.KeyValue) { writeVar(&b, promName(kv.Key), kv.Value) })
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte(b.String()))
	})
}

// promName maps an expvar key to [a-zA-Z0-9_]; a leading digit gets an underscore in front.
func promName(s string) string {
	out := []byte(s)
	for i, c := range out {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_') {
			out[i] = '_'
		}
	}
	if len(out) > 0 && out[0] >= '0' && out[0] <= '9' {
		return "_" + string(out)
	}
	return string(out)
}

// labelValue escapes a label value as the text format requires.
func labelValue(s string) string {
	return strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`).Replace(s)
}

// number reads any Go numeric as a float64; ok is false for strings, maps and the rest.
func number(v any) (float64, bool) {
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(rv.Int()), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return float64(rv.Uint()), true
	case reflect.Float32, reflect.Float64:
		return rv.Float(), true
	}
	return 0, false
}

func fmtNum(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

// writeVar renders one expvar family, or nothing if its value has no numeric shape.
func writeVar(b *strings.Builder, name string, v expvar.Var) {
	switch x := v.(type) {
	case *expvar.Int:
		fmt.Fprintf(b, "# TYPE %s gauge\n%s %d\n", name, name, x.Value())
	case *expvar.Float:
		fmt.Fprintf(b, "# TYPE %s gauge\n%s %s\n", name, name, fmtNum(x.Value()))
	case *expvar.Map:
		rows := map[string]float64{}
		x.Do(func(kv expvar.KeyValue) {
			switch n := kv.Value.(type) {
			case *expvar.Int:
				rows[kv.Key] = float64(n.Value())
			case *expvar.Float:
				rows[kv.Key] = n.Value()
			}
		})
		if len(rows) == 0 {
			return
		}
		fmt.Fprintf(b, "# TYPE %s gauge\n", name)
		for _, k := range sortedKeys(rows) {
			fmt.Fprintf(b, "%s{key=\"%s\"} %s\n", name, labelValue(k), fmtNum(rows[k]))
		}
	case expvar.Func:
		writeFunc(b, name, x.Value())
	}
}

// writeFunc renders what an expvar.Func returns: a histogram snapshot, or a map of numbers
// (the "runtime" var and Gauge funcs) as one gauge per key.
func writeFunc(b *strings.Builder, name string, val any) {
	if h, ok := val.(HistSnapshot); ok {
		writeHist(b, name, h)
		return
	}
	rv := reflect.ValueOf(val)
	if rv.Kind() != reflect.Map || rv.Type().Key().Kind() != reflect.String {
		return
	}
	rows := map[string]float64{}
	for _, k := range rv.MapKeys() {
		if f, ok := number(rv.MapIndex(k).Interface()); ok {
			rows[promName(k.String())] = f
		}
	}
	for _, k := range sortedKeys(rows) {
		fmt.Fprintf(b, "# TYPE %s_%s gauge\n%s_%s %s\n", name, k, name, k, fmtNum(rows[k]))
	}
}

// writeHist writes the Prometheus histogram shape. HistSnapshot.LE is already cumulative, so the
// buckets copy straight across (numeric order, "+Inf" last = count).
func writeHist(b *strings.Builder, name string, h HistSnapshot) {
	fmt.Fprintf(b, "# TYPE %s histogram\n", name)
	les := make([]int64, 0, len(h.LE))
	for k := range h.LE {
		if n, err := strconv.ParseInt(k, 10, 64); err == nil {
			les = append(les, n)
		}
	}
	sort.Slice(les, func(i, j int) bool { return les[i] < les[j] })
	for _, n := range les {
		fmt.Fprintf(b, "%s_bucket{le=\"%d\"} %d\n", name, n, h.LE[strconv.FormatInt(n, 10)])
	}
	fmt.Fprintf(b, "%s_bucket{le=\"+Inf\"} %d\n%s_sum %d\n%s_count %d\n", name, h.Count, name, h.SumMs, name, h.Count)
}

func sortedKeys(m map[string]float64) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
