package hostcmd

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// The response types actually exchanged with the host command. The anonymous
// tracker replies mirror tracker_adapter.go; identical struct types are equal.
func exchangedResponses() map[string]reflect.Type {
	return map[string]reflect.Type{
		"hello":     reflect.TypeOf(RunIdentity{}),
		"facts":     reflect.TypeOf(factsResponse{}),
		"current":   reflect.TypeOf(currentResponse{}),
		"observe":   reflect.TypeOf(actionResponse{}),
		"facts/trk": reflect.TypeOf(TrackerFacts{}),
		"discover": reflect.TypeOf(struct {
			Identity RunIdentity      `json:"identity"`
			Scope    tracker.Scope    `json:"scope"`
			Snapshot tracker.Snapshot `json:"snapshot"`
		}{}),
		"parent.get": reflect.TypeOf(struct {
			Identity RunIdentity `json:"identity"`
			Parent   string      `json:"parent"`
		}{}),
		"parent.cas": reflect.TypeOf(struct {
			Identity RunIdentity       `json:"identity"`
			ID       contract.ActionID `json:"id"`
			Applied  bool              `json:"applied"`
		}{}),
	}
}

// canonical builds the minimal complete reply shape for t: every field
// present, one element per list and map, null only for pointers.
func canonical(t reflect.Type, depth int) any {
	if depth > 20 {
		return nil
	}
	if t.Kind() == reflect.Pointer {
		return nil
	}
	if t == reflect.TypeOf(time.Time{}) {
		return "2026-01-01T00:00:00Z"
	}
	switch t.Kind() {
	case reflect.String:
		return ""
	case reflect.Bool:
		return false
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Float32, reflect.Float64:
		return json.Number("0")
	case reflect.Slice:
		return []any{canonical(t.Elem(), depth+1)}
	case reflect.Map:
		return map[string]any{"k": canonical(t.Elem(), depth+1)}
	case reflect.Struct:
		fields := map[string]shapeField{}
		if !collectFields(t, fields, 0) {
			panic(t.String())
		}
		obj := map[string]any{}
		for name, f := range fields {
			obj[name] = canonical(f.typ, depth+1)
		}
		return obj
	}
	return nil
}

func clone(v any) any {
	raw, _ := json.Marshal(v)
	var out any
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.UseNumber()
	_ = d.Decode(&out)
	return out
}

type shapeCase struct {
	desc string
	doc  any
}

// mutations yields, for every object field reachable in root: the field
// removed (when required), renamed to a case alias, and set to null (when
// not a pointer). Each must be refused.
func mutations(root any, t reflect.Type) []shapeCase {
	var out []shapeCase
	var walk func(path []any, v any, t reflect.Type)
	at := func(doc any, path []any) any {
		for _, p := range path {
			switch k := p.(type) {
			case string:
				doc = doc.(map[string]any)[k]
			case int:
				doc = doc.([]any)[k]
			}
		}
		return doc
	}
	walk = func(path []any, v any, t reflect.Type) {
		for t.Kind() == reflect.Pointer {
			t = t.Elem()
		}
		if t == reflect.TypeOf(time.Time{}) {
			return
		}
		switch t.Kind() {
		case reflect.Slice:
			if list, ok := v.([]any); ok {
				for i, e := range list {
					walk(append(append([]any{}, path...), i), e, t.Elem())
				}
			}
		case reflect.Map:
			if obj, ok := v.(map[string]any); ok {
				for k, e := range obj {
					p := append(append([]any{}, path...), k)
					if t.Elem().Kind() != reflect.Pointer && t.Elem().Kind() != reflect.Interface {
						doc := clone(root)
						at(doc, path).(map[string]any)[k] = nil
						out = append(out, shapeCase{"null map value " + pathString(p), doc})
					}
					walk(p, e, t.Elem())
				}
			}
		case reflect.Struct:
			obj, ok := v.(map[string]any)
			if !ok {
				return
			}
			fields := map[string]shapeField{}
			collectFields(t, fields, 0)
			for name, f := range fields {
				p := append(append([]any{}, path...), name)
				if !f.optional {
					doc := clone(root)
					delete(at(doc, path).(map[string]any), name)
					out = append(out, shapeCase{"missing " + pathString(p), doc})
				}
				if alias := caseAlias(name); alias != name {
					if _, real := fields[alias]; !real {
						doc := clone(root)
						m := at(doc, path).(map[string]any)
						m[alias] = m[name]
						delete(m, name)
						out = append(out, shapeCase{"alias " + alias + " at " + pathString(p), doc})
					}
				}
				if f.typ.Kind() != reflect.Pointer && f.typ.Kind() != reflect.Interface {
					doc := clone(root)
					at(doc, path).(map[string]any)[name] = nil
					out = append(out, shapeCase{"null " + pathString(p), doc})
				}
				walk(p, obj[name], f.typ)
			}
		}
	}
	walk(nil, root, t)
	return out
}

func caseAlias(name string) string {
	r := []rune(name)
	if unicode.IsUpper(r[0]) {
		r[0] = unicode.ToLower(r[0])
	} else {
		r[0] = unicode.ToUpper(r[0])
	}
	return string(r)
}

func pathString(path []any) string {
	var b strings.Builder
	for _, p := range path {
		b.WriteString("/")
		raw, _ := json.Marshal(p)
		b.WriteString(strings.Trim(string(raw), `"`))
	}
	return b.String()
}

func TestShapeOfExchangedResponses(t *testing.T) {
	for op, typ := range exchangedResponses() {
		t.Run(op, func(t *testing.T) {
			doc := canonical(typ, 0)
			raw, err := json.Marshal(doc)
			must(t, err)
			if !checkShape(raw, typ) {
				t.Fatalf("canonical refused: %s", raw)
			}
			if err := decodeStrict(raw, reflect.New(typ).Interface()); err != nil {
				t.Fatalf("canonical not decodable: %v %s", err, raw)
			}
			cases := mutations(doc, typ)
			t.Logf("%d mutations", len(cases))
			if len(cases) == 0 {
				t.Fatal("no mutations")
			}
			for _, c := range cases {
				raw, err := json.Marshal(c.doc)
				must(t, err)
				if checkShape(raw, typ) {
					t.Errorf("%s accepted: %s", c.desc, raw)
				}
			}
		})
	}
}

func TestShapeAuthorityFacts(t *testing.T) {
	typ := reflect.TypeOf(currentResponse{})
	base := canonical(typ, 0).(map[string]any)
	rule := func(doc any) map[string]any {
		return doc.(map[string]any)["facts"].(map[string]any)["StandingRules"].([]any)[0].(map[string]any)
	}
	grant := func(doc any) map[string]any {
		return doc.(map[string]any)["facts"].(map[string]any)["Grants"].([]any)[0].(map[string]any)["Grant"].(map[string]any)
	}
	check := func(name string, doc any, want bool) {
		t.Helper()
		raw, err := json.Marshal(doc)
		must(t, err)
		if got := checkShape(raw, typ); got != want {
			t.Errorf("%s: got %v want %v: %s", name, got, want, raw)
		}
	}
	check("canonical (revokedAt explicit null)", base, true)

	doc := clone(base)
	rule(doc)["revokedAt"] = "2026-01-02T00:00:00Z"
	check("standing rule revoked", doc, true)

	doc = clone(base)
	delete(rule(doc), "revokedAt")
	check("standing rule revokedAt missing", doc, false)

	doc = clone(base)
	rule(doc)["RevokedAt"] = nil
	delete(rule(doc), "revokedAt")
	check("standing rule RevokedAt alias", doc, false)

	doc = clone(base)
	rule(doc)["selector"].(map[string]any)["params"] = map[string]any{"env": nil}
	check("selector param null value", doc, false)

	doc = clone(base)
	rule(doc)["selector"].(map[string]any)["params"] = nil
	check("selector params null", doc, false)

	doc = clone(base)
	rule(doc)["selector"].(map[string]any)["params"] = map[string]any{}
	check("selector params empty", doc, true)

	doc = clone(base)
	delete(grant(doc), "revokedAt")
	check("grant revokedAt omitempty absent", doc, true)

	doc = clone(base)
	delete(doc.(map[string]any)["facts"].(map[string]any), "SelectedRuleID")
	check("facts SelectedRuleID missing", doc, false)

	doc = clone(base)
	f := doc.(map[string]any)["facts"].(map[string]any)
	f["allowed"] = f["Allowed"]
	delete(f, "Allowed")
	check("facts allowed alias", doc, false)

	doc = clone(base)
	doc.(map[string]any)["facts"].(map[string]any)["Allowed"] = nil
	check("facts Allowed null", doc, false)

	doc = clone(base)
	doc.(map[string]any)["facts"].(map[string]any)["Allowed"] = []any{}
	check("facts Allowed empty", doc, true)

	doc = clone(base)
	doc.(map[string]any)["facts"].(map[string]any)["Now"] = nil
	check("facts Now null", doc, false)

	doc = clone(base)
	doc.(map[string]any)["facts"].(map[string]any)["HostProtections"] = "true"
	check("facts HostProtections string", doc, false)
}
