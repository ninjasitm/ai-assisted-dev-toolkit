package engine

import "testing"

func TestSetupCommandFactsShapes(t *testing.T) {
	for _, tc := range []struct {
		name, harness, path, scope string
		global, want               bool
	}{
		{"nitm:plan", "claude", ".claude/commands/nitm/plan.md", "project", false, true},
		{"nitm-plan", "cursor", ".cursor/commands/nitm-plan.md", "project", false, true},
		{"nitm:plan", "copilot", ".github/prompts/nitm-plan.prompt.md", "project", false, true},
		{"$nitm-plan", "codex", ".codex/skills/nitm-plan/SKILL.md", "project", false, true},
		{"/$nitm-plan", "codex", ".codex/skills/nitm-plan/SKILL.md", "project", false, false},
		{"nitm-plan", "codex", ".codex/skills/nitm-plan/SKILL.md", "project", false, false},
		{"nitm:plan", "opencode", ".opencode/opencode.jsonc", "project", false, true},
		{"nitm:plan", "opencode", "opencode.json", "global", true, false},
		{"nitm:tasks", "opencode", "opencode.json", "global", true, true},
		{"nitm:factory", "opencode", "nitm/commands/factory.md", "global", true, true},
		{"nitm:plan", "opencode", "nitm/commands/plan.md", "global", true, false},
		{"plan", "claude", ".claude/commands/plan.md", "project", false, true},
		{"ponytail", "opencode", "commands/ponytail.md", "global", true, true},
		{"nitm:unknown", "opencode", "opencode.jsonc", "global", true, false},
		{"nitm:plan", "opencode", "../opencode.jsonc", "project", false, false},
		{"nitm:plan", "opencode", "/tmp/opencode.jsonc", "project", false, false},
		{"nitm:plan", "opencode", "nitm/commands/unknown.md", "global", true, false},
		{"nitm:plan", "claude", ".claude/commands/nitm/unknown.md", "project", false, false},
		{"plan", "claude", ".claude/commands/nitm/unknown.md", "project", false, false},
		{"plan", "opencode", ".opencode/opencode.jsonc", "project", false, false},
		{"evil:plan", "claude", ".claude/commands/plan.md", "project", false, false},
		{"/nitm:tasks", "opencode", "opencode.jsonc", "global", true, true},
		{"//nitm:plan", "opencode", "opencode.jsonc", "global", true, false},
	} {
		t.Run(tc.name+"/"+tc.path, func(t *testing.T) {
			if got := validSetupCommand(setupWorkflow{Name: tc.name, Harness: tc.harness, Path: tc.path, Scope: tc.scope}, tc.global); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestSetupGlobalCommandUnits(t *testing.T) {
	for _, tc := range []struct {
		key  string
		want bool
	}{
		{"nitm/commands/factory.md", true},
		{"commands/nitm:factory", true},
		{"commands/nitm:plan", false},
		{"nitm/commands/plan.md", false},
		{"commands/ponytail.md", true},
		{"nitm/commands/unknown.md", false},
		{"nitm/commands/../factory.md", false},
		{"/nitm/commands/factory.md", false},
	} {
		if got := validSetupGlobalKey(tc.key); got != tc.want {
			t.Fatalf("%s: got %v, want %v", tc.key, got, tc.want)
		}
	}
}
