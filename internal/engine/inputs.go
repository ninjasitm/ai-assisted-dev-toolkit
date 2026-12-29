package engine

// The files a decision's digest covers, named so the app can link each one and
// say which one stopped it from being answered.

import (
	"slices"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const roleTasks = "tasks"

// boundInput is one of those files. ReadFactoryAttachment serves it by ID.
type boundInput struct {
	ID   string `json:"id"`
	Role string `json:"role"` // spec, plan, tasks, image, mockup, file, review or evidence
	Name string `json:"name"` // repository-relative
	// SHA256 ignores checkbox progress and ticket keys in a task list.
	SHA256 string `json:"sha256"`
	// JobFolder files are read from the main checkout, not the build location.
	JobFolder bool `json:"jobFolder,omitempty"`
}

func input(role, name string, data []byte) boundInput {
	in := boundInput{ID: attachmentID(name), Role: role, Name: name}
	in.SHA256 = in.digest(data)
	return in
}

func (in boundInput) digest(data []byte) string {
	if in.Role == roleTasks {
		return contract.Digest(normalizeTasks(data))
	}
	return contract.Digest(data)
}

// mergeInputs adds each file not yet listed.
func mergeInputs(list, more []boundInput) []boundInput {
	for _, in := range more {
		if !slices.ContainsFunc(list, func(o boundInput) bool { return o.Name == in.Name }) {
			list = append(list, in)
		}
	}
	return list
}

// read returns the file when it still holds the bound content, else what is
// wrong with it: missing, unreadable or changed.
func (f *factoryRun) read(j state.Job, in boundInput) (data []byte, problem string) {
	defer func() {
		if err := f.repo.gitFailure(); err != nil {
			data, problem = nil, err.Error()
		}
	}()
	at := gitRepo{Checkout: f.repo.Main}
	if !in.JobFolder {
		r, _, err := f.location(j)
		if err != nil {
			return nil, "unreadable"
		}
		at = r
	}
	data, ok := at.read(in.Name)
	switch {
	case !ok:
		if at.absent(in.Name) {
			return nil, "missing"
		}
		return nil, "unreadable"
	case in.digest(data) != in.SHA256:
		return nil, "changed"
	}
	return data, ""
}
