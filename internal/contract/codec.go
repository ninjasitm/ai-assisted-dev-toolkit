package contract

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
)

// Validator is implemented by every top-level contract type.
type Validator interface {
	Validate() error
}

// Decode reads exactly one JSON document from r into v. It refuses documents
// whose schemaVersion is not SchemaVersion (ErrUnsupportedVersion), unknown
// fields and trailing data, then runs v.Validate when v implements Validator.
func Decode(r io.Reader, v any) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return fmt.Errorf("contract: read: %w", err)
	}
	var head struct {
		SchemaVersion *int `json:"schemaVersion"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		return fmt.Errorf("contract: decode: %w", err)
	}
	if head.SchemaVersion == nil {
		return fmt.Errorf("%w: missing", ErrUnsupportedVersion)
	}
	if *head.SchemaVersion != SchemaVersion {
		return fmt.Errorf("%w: got %d, want %d", ErrUnsupportedVersion, *head.SchemaVersion, SchemaVersion)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("contract: decode: %w", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return fmt.Errorf("contract: decode: trailing data after document")
	}
	if val, ok := v.(Validator); ok {
		return val.Validate()
	}
	return nil
}

// Encode validates v (when it implements Validator) and writes it as
// deterministic, two-space indented JSON followed by a newline.
func Encode(w io.Writer, v any) error {
	if val, ok := v.(Validator); ok {
		if err := val.Validate(); err != nil {
			return err
		}
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	return enc.Encode(v)
}
