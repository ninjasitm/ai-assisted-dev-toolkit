package engine

// Refusals name the field, ref or path at fault and never print what it holds.

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// decodeFault says where a request left the schema.
func decodeFault(err error) string {
	const base = "request does not match the schema"
	var wrong *json.UnmarshalTypeError
	var syntax *json.SyntaxError
	switch {
	case errors.As(err, &wrong) && wrong.Field != "":
		return fmt.Sprintf("%s: field %q has the wrong type", base, clip(wrong.Field))
	case errors.As(err, &wrong):
		return fmt.Sprintf("%s: wrong type at byte %d", base, wrong.Offset)
	case errors.As(err, &syntax):
		return fmt.Sprintf("%s: not valid JSON at byte %d", base, syntax.Offset)
	case errors.Is(err, contract.ErrUnsupportedVersion):
		return base + ": schemaVersion must be 1"
	}
	if _, name, ok := strings.Cut(err.Error(), "json: unknown field "); ok {
		// Only disclose this known field; arbitrary field names may contain credentials.
		if name == `"revision"` {
			return base + ": unknown field " + clip(name)
		}
		return base + ": unknown field"
	}
	return base
}

var (
	quotedValue = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)
	faultyField = regexp.MustCompile(`(?:job: |; |invalid: )([A-Za-z]+(?:\[\d+\])?)`)
)

// recordFault names the fields the store refused, without their values.
func recordFault(err error) string {
	var fields []string
	for _, m := range faultyField.FindAllStringSubmatch(quotedValue.ReplaceAllString(err.Error(), ""), -1) {
		if m[1] != "job" {
			fields = append(fields, m[1])
		}
	}
	if len(fields) == 0 {
		return "the record fails validation"
	}
	return "the record fails validation: " + clip(strings.Join(fields, ", "))
}
