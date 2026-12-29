package hostcmd

import (
	"bytes"
	"encoding"
	"encoding/json"
	"reflect"
	"strings"
)

var (
	jsonUnmarshaler = reflect.TypeOf((*json.Unmarshaler)(nil)).Elem()
	textUnmarshaler = reflect.TypeOf((*encoding.TextUnmarshaler)(nil)).Elem()
)

// checkShape verifies that raw has exactly the shape encoding/json would
// produce for t, before the case-insensitive decoder runs:
//   - object keys match field names case-sensitively; aliases and unknown keys are refused;
//   - every field without omitempty is present;
//   - null is accepted only for pointer and interface types, never for
//     strings, numbers, booleans, structs, maps, slices or their elements;
//   - JSON kinds match the Go kinds.
func checkShape(raw []byte, t reflect.Type) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var v any
	if d.Decode(&v) != nil {
		return false
	}
	return shapeOK(v, t, 0)
}

type shapeField struct {
	typ      reflect.Type
	optional bool
	quoted   bool
}

func shapeOK(v any, t reflect.Type, depth int) bool {
	if depth > 64 {
		return false
	}
	if t.Kind() == reflect.Pointer {
		return v == nil || shapeOK(v, t.Elem(), depth+1)
	}
	if t.Kind() == reflect.Interface {
		return t.NumMethod() == 0
	}
	if v == nil {
		return false
	}
	// Custom decoders (time.Time and similar) own their format; the
	// strict decoder validates it after this pass.
	if reflect.PointerTo(t).Implements(jsonUnmarshaler) || t.Implements(jsonUnmarshaler) {
		return true
	}
	if reflect.PointerTo(t).Implements(textUnmarshaler) || t.Implements(textUnmarshaler) {
		_, ok := v.(string)
		return ok
	}
	switch t.Kind() {
	case reflect.String:
		_, ok := v.(string)
		return ok
	case reflect.Bool:
		_, ok := v.(bool)
		return ok
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		_, ok := v.(json.Number)
		return ok
	case reflect.Slice, reflect.Array:
		if t.Elem().Kind() == reflect.Uint8 && t.Kind() == reflect.Slice {
			_, ok := v.(string)
			return ok
		}
		list, ok := v.([]any)
		if !ok || (t.Kind() == reflect.Array && len(list) != t.Len()) {
			return false
		}
		for _, e := range list {
			if !shapeOK(e, t.Elem(), depth+1) {
				return false
			}
		}
		return true
	case reflect.Map:
		obj, ok := v.(map[string]any)
		if !ok || t.Key().Kind() != reflect.String {
			return false
		}
		for _, e := range obj {
			if !shapeOK(e, t.Elem(), depth+1) {
				return false
			}
		}
		return true
	case reflect.Struct:
		obj, ok := v.(map[string]any)
		if !ok {
			return false
		}
		fields := map[string]shapeField{}
		if !collectFields(t, fields, 0) {
			return false
		}
		for key, e := range obj {
			f, ok := fields[key]
			if !ok {
				return false
			}
			if f.quoted {
				if _, ok := e.(string); !ok {
					return false
				}
				continue
			}
			if !shapeOK(e, f.typ, depth+1) {
				return false
			}
		}
		for name, f := range fields {
			if _, ok := obj[name]; !ok && !f.optional {
				return false
			}
		}
		return true
	}
	return false
}

// collectFields lists the JSON fields of t, flattening untagged embedded
// structs as encoding/json does. Ambiguous names are refused.
func collectFields(t reflect.Type, out map[string]shapeField, depth int) bool {
	if depth > 8 {
		return false
	}
	for i := 0; i < t.NumField(); i++ {
		sf := t.Field(i)
		tag := sf.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, opts, _ := strings.Cut(tag, ",")
		ft := sf.Type
		if sf.Anonymous && name == "" {
			et := ft
			if et.Kind() == reflect.Pointer {
				et = et.Elem()
			}
			if et.Kind() == reflect.Struct {
				// Pointer embeds are decoded only if allocatable; refuse them.
				if ft.Kind() == reflect.Pointer || !collectFields(et, out, depth+1) {
					return false
				}
				continue
			}
		}
		if !sf.IsExported() {
			continue
		}
		if name == "" {
			name = sf.Name
		}
		if _, dup := out[name]; dup {
			return false
		}
		f := shapeField{typ: ft}
		for _, o := range strings.Split(opts, ",") {
			switch o {
			case "omitempty", "omitzero":
				f.optional = true
			case "string":
				switch ft.Kind() {
				case reflect.String, reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
					reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Float32, reflect.Float64:
					f.quoted = true
				}
			}
		}
		out[name] = f
	}
	return true
}
