package contract

import (
	"errors"
	"fmt"
	"strings"
)

// ErrUnsupportedVersion reports a document whose schemaVersion is missing or
// differs from SchemaVersion.
var ErrUnsupportedVersion = errors.New("contract: unsupported schemaVersion")

// Problem is one structural validation failure. Field is a dotted JSON path.
type Problem struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

// ValidationError aggregates every problem found in one record.
type ValidationError struct {
	Problems []Problem `json:"problems"`
}

func (e *ValidationError) Error() string {
	parts := make([]string, len(e.Problems))
	for i, p := range e.Problems {
		parts[i] = p.Field + ": " + p.Message
	}
	return "contract: invalid: " + strings.Join(parts, "; ")
}

type problems []Problem

func (p *problems) add(field, format string, args ...any) {
	*p = append(*p, Problem{Field: field, Message: fmt.Sprintf(format, args...)})
}

func (p problems) err() error {
	if len(p) == 0 {
		return nil
	}
	return &ValidationError{Problems: p}
}

func join(prefix, field string) string {
	if prefix == "" {
		return field
	}
	return prefix + "." + field
}

func index(prefix string, i int) string {
	return fmt.Sprintf("%s[%d]", prefix, i)
}

func checkVersion(p *problems, v int) {
	if v != SchemaVersion {
		p.add("schemaVersion", "got %d, want %d", v, SchemaVersion)
	}
}
