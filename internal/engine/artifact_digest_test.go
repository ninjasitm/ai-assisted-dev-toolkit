package engine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// The app compares a listed file with what a decision showed.
func TestArtifactDigestMatchesTheDecisionInput(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/a.png"), "png")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "# Spec\n\n![a](a.png)\n")
	write(t, filepath.Join(r.main, "docs/f/tasks.md"), "- [ ] one\n")
	r.create("awaiting-spec")
	r.publish("spec_confirmation")
	digests := func() map[string]string {
		out := map[string]string{}
		for _, a := range r.read().Jobs[0].Artifacts {
			if (a.SHA256 != "") != a.Available {
				t.Errorf("%+v", a)
			}
			out[a.Name] = a.SHA256
		}
		return out
	}
	before := digests()
	inputs := r.read().Jobs[0].Pending[0].Inputs
	if len(inputs) != 2 {
		t.Fatal(inputs)
	}
	for _, in := range inputs {
		if !strings.HasPrefix(in.SHA256, "sha256:") || before[in.Name] != in.SHA256 {
			t.Errorf("%s: %s, shown %s", in.Name, before[in.Name], in.SHA256)
		}
	}
	// A task list is compared as decisions compare it: ticking a box is progress.
	tasks := input(roleTasks, "docs/f/tasks.md", []byte("- [ ] one\n")).SHA256
	write(t, filepath.Join(r.main, "docs/f/tasks.md"), "- [x] one\n")
	write(t, filepath.Join(r.main, "docs/f/a.png"), "new")
	if after := digests(); after["docs/f/a.png"] != contract.Digest([]byte("new")) || after["docs/f/spec.md"] != before["docs/f/spec.md"] ||
		before["docs/f/tasks.md"] != tasks || after["docs/f/tasks.md"] != tasks {
		t.Errorf("%v", after)
	}

	// Missing, a link out of the checkout and too large: listed or not, never with a digest.
	r.set(map[string]any{"mockup_files": map[string]any{"spec": []string{"docs/f/big.png", "docs/f/link.png", "docs/f/none.png"}}})
	write(t, filepath.Join(r.main, "docs/f/big.png"), strings.Repeat("x", maxArtifactBytes+1))
	outside := filepath.Join(filepath.Dir(r.main), "secret.png")
	write(t, outside, "secret")
	if err := os.Symlink(outside, filepath.Join(r.main, "docs/f/link.png")); err != nil {
		t.Skip(err)
	}
	after := digests()
	for _, name := range []string{"big", "link", "none"} {
		if sum, listed := after["docs/f/"+name+".png"]; !listed || sum != "" {
			t.Errorf("%s: %v %q", name, listed, sum)
		}
	}
}
