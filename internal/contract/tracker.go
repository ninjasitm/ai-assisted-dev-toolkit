package contract

// Provider names a tracker provider. Mappings depend on demonstrated adapter
// capabilities, which the tracker service owns.
type Provider string

const (
	ProviderJira      Provider = "jira"
	ProviderGitHub    Provider = "github"
	ProviderGitLab    Provider = "gitlab"
	ProviderLinear    Provider = "linear"
	ProviderBitbucket Provider = "bitbucket"
	ProviderNone      Provider = "none"
)

// Valid reports whether p is a defined provider.
func (p Provider) Valid() bool {
	switch p {
	case ProviderJira, ProviderGitHub, ProviderGitLab, ProviderLinear, ProviderBitbucket, ProviderNone:
		return true
	}
	return false
}

// TrackerRef references one tracker record. Identity is the configured
// connection plus the provider-stable record ID; Project and Key are display
// metadata that may change (for example after a rename).
type TrackerRef struct {
	Connection string `json:"connection"`
	Project    string `json:"project,omitempty"`
	ID         string `json:"id"`
	Key        string `json:"key,omitempty"`
}

// TrackerIdentity is the stable identity of a tracker record.
type TrackerIdentity struct {
	Connection string
	ID         string
}

// Identity returns the stable identity of r, ignoring display metadata.
func (r TrackerRef) Identity() TrackerIdentity {
	return TrackerIdentity{Connection: r.Connection, ID: r.ID}
}

func (r TrackerRef) validate(prefix string, p *problems) {
	if r.Connection == "" {
		p.add(join(prefix, "connection"), "required")
	}
	if r.ID == "" {
		p.add(join(prefix, "id"), "required (provider-stable record id)")
	}
}
