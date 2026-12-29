// Package engine connects local commands to the v7 workflow services.
package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/roadmaps"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/hostcmd"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/workflow"
)

const maxInput = 4 << 20
const maxOutput = 64 << 10

// Protected runners mount one persistent state directory per repository.
// The checkout is cwd; project input cannot override either path.
func runHost(ctx context.Context, args []string, stdin io.Reader) (any, contract.ExitCode, error) {
	if len(args) != 2 {
		return nil, contract.ExitFailure, usage
	}
	switch args[0] + " " + args[1] {
	case "ci validate", "ci resume", "tracker preview", "tracker sync":
	default:
		return nil, contract.ExitFailure, usage
	}
	data, err := io.ReadAll(io.LimitReader(stdin, maxInput+1))
	if err != nil || len(data) > maxInput {
		return nil, contract.ExitFailure, usage
	}
	if args[0] == "ci" {
		var in continuation.Input
		if contract.Decode(bytes.NewReader(data), &in) != nil || in.Command != args[1] {
			return nil, contract.ExitFailure, usage
		}
	}
	root, err := os.Getwd()
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	if _, err := findRepo(root); errors.Is(err, errPractice) || practiceDir(root) != "" {
		return nil, contract.ExitRefused, errPracticeCommand
	}
	dir, err := os.UserConfigDir()
	if err != nil || !filepath.IsAbs(dir) {
		return nil, contract.ExitRefused, errors.New("protected configuration unavailable")
	}
	store := filepath.Join(dir, "nitm", "protected-state")
	client, err := hostcmd.Open(root, store)
	if err != nil {
		return map[string]any{"schemaVersion": contract.SchemaVersion, "outcome": contract.OutcomeRefused, "error": "protected host required"}, contract.ExitRefused, nil
	}
	defer client.Close()
	if args[0] == "tracker" {
		return protectedTracker(ctx, client, root, store, data, args[1] == "preview")
	}
	return runCI(ctx, root, store, data, hostcmd.NewCI(client, root, store, args[1] == "validate"))
}

func runCI(ctx context.Context, root, store string, data []byte, host continuation.Host) (any, contract.ExitCode, error) {
	d, err := continuation.Run(ctx, root, store, data, host)
	if err != nil && d.State == "" {
		return nil, contract.ExitFailure, err
	}
	return d, d.ExitCode(), err
}

var usage = errors.New("usage: nitm {workflow evaluate|evidence ref|ci resume|roadmap bootstrap|roadmap sync|roadmap validate|roadmap status|tracker preview|tracker sync|analytics record|analytics summary|analytics batch|analytics off|analytics on|analytics erase|analytics setup|factory transition|factory gate|factory session|factory wait <job>|factory delivery|factory cleanup|factory unbind <job>|factory publish <job> [--yes <commit>]|factory merge <job> [--yes <commit>] [--anyway <commit>]|factory auto-pr on|off|status|factory autonomous on|off|status|factory oracle|factory deploy-log|setup check|setup history|setup erase} [options] or nitm host {ci validate|ci resume|tracker preview|tracker sync}")

// Run writes a single machine-readable outcome. An invalid input must never
// echo the supplied JSON (which may contain untrusted or private fields).
func Run(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer) contract.ExitCode {
	result, code, err := dispatch(ctx, args, stdin)
	if err != nil {
		if code == contract.ExitOK {
			code = contract.ExitFailure
		}
		if result == nil {
			msg := "request failed; check the schema, paths and prerequisites"
			if errors.Is(err, usage) {
				msg = usage.Error()
			}
			result = map[string]any{"schemaVersion": contract.SchemaVersion, "outcome": code.Outcome(), "error": msg}
		}
	}
	data, err := json.Marshal(result)
	if err != nil || len(data) > maxOutput {
		data = []byte(`{"schemaVersion":1,"outcome":"failure","error":"invalid or oversized response"}`)
		code = contract.ExitFailure
	}
	if _, err := stdout.Write(append(data, '\n')); err != nil {
		return contract.ExitFailure
	}
	if r, ok := result.(factoryResult); ok && r.replied != nil {
		r.replied()
	}
	return code
}

func dispatch(ctx context.Context, args []string, stdin io.Reader) (any, contract.ExitCode, error) {
	if len(args) < 2 {
		return nil, contract.ExitFailure, usage
	}
	if args[0] == "host" {
		return runHost(ctx, args[1:], stdin)
	}
	if args[0] == "setup" {
		return setupCommand(ctx, args[1:], stdin)
	}
	command := args[0] + " " + args[1]
	rest, subject := args[2:], ""
	if (command == "factory wait" || command == "factory unbind" || command == "factory publish" || command == "factory merge" || command == "factory auto-pr" || command == "factory autonomous") && len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		subject, rest = rest[0], rest[1:]
	}
	if command == "tracker sync" && len(args) == 2 {
		// Tracker synchronization and discovery need protected host authority
		// (TrackerHost). The standalone CLI has no grants and accepts no
		// authority, scope or credential flags, so it always refuses.
		return map[string]any{"schemaVersion": contract.SchemaVersion, "outcome": contract.OutcomeRefused, "error": "protected host required"}, contract.ExitRefused, nil
	}
	flags := flag.NewFlagSet("nitm", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	root, store, job := ".", "", ""
	var kind, ref, revision, yes, anyway string
	write, local, dryRun := false, false, false
	flags.StringVar(&root, "root", root, "repository root")
	flags.StringVar(&store, "state", "", "private local state directory")
	decisionID, timeout, interval := "", waitTimeout, waitInterval
	switch command {
	case "factory wait":
		flags.StringVar(&decisionID, "decision", "", "decision to wait for")
		flags.DurationVar(&timeout, "timeout", timeout, "how long to wait; 0 looks once")
		flags.DurationVar(&interval, "interval", interval, "how often to look")
	case "factory publish", "factory merge":
		flags.StringVar(&yes, "yes", "", "the commit the user agreed to")
		if command == "factory merge" {
			flags.StringVar(&anyway, "anyway", "", "the commit the user explicitly agreed to merge despite an optional failed check")
		}
	case "factory gate", "factory session", "factory unbind", "factory delivery", "factory cleanup", "factory auto-pr", "factory autonomous", "factory oracle", "factory deploy-log":
	case "evidence ref":
		flags.StringVar(&kind, "kind", "", "evidence kind")
		flags.StringVar(&ref, "ref", "", "repository-relative file represented by stdin")
		flags.StringVar(&revision, "revision", "", "subject revision")
	case "roadmap bootstrap", "roadmap sync":
		flags.BoolVar(&write, "write", false, "allow local creation or safe refresh")
	case "analytics summary":
		flags.StringVar(&job, "job", "", "job identifier")
	case "analytics setup":
		flags.BoolVar(&dryRun, "dry-run", false, "say what would change and write nothing")
	case "tracker sync":
		flags.BoolVar(&local, "local", false, "record and report local pending entries")
	case "roadmap validate", "roadmap status", "workflow evaluate", "ci resume", "analytics record", "analytics batch",
		"analytics off", "analytics on", "analytics erase", "tracker preview", "factory transition":
	default:
		return nil, contract.ExitFailure, usage
	}
	if flags.Parse(rest) != nil || flags.NArg() != 0 {
		return nil, contract.ExitFailure, usage
	}
	switch command {
	case "factory publish", "factory merge", "factory auto-pr", "factory autonomous":
		// The person's consent is for the project's own job records.
		acts := command == "factory publish" || command == "factory merge"
		if store != "" || subject == "" || (!acts && subject != "on" && subject != "off" && subject != "status") {
			return nil, contract.ExitFailure, usage
		}
		if acts && yes == "" {
			invalid := false
			flags.Visit(func(f *flag.Flag) { invalid = invalid || f.Name == "yes" })
			if invalid {
				return nil, contract.ExitFailure, usage
			}
		}
	case "factory deploy-log":
		if store != "" {
			return nil, contract.ExitFailure, usage
		}
	}
	if command == "tracker sync" && !local {
		return nil, contract.ExitFailure, usage
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return nil, contract.ExitFailure, err
	}
	if err := practiceOnly(command, root, &store); err != nil {
		var fe *factoryError
		errors.As(err, &fe)
		out, exit, _ := waitResult(fe.exit, fe.code, fe.text)
		return out, exit, nil
	}
	switch command {
	case "factory gate":
		data, err := io.ReadAll(io.LimitReader(stdin, maxGateBytes+1))
		if err != nil {
			data = nil
		}
		out, code := gate(root, store, data)
		return out, code, nil
	case "factory session":
		data, err := io.ReadAll(io.LimitReader(stdin, maxGateBytes+1))
		if err != nil {
			return nil, contract.ExitFailure, errors.New("invalid input")
		}
		return reportSession(root, store, data)
	case "factory delivery":
		data, err := io.ReadAll(io.LimitReader(stdin, maxGateBytes+1))
		if err != nil {
			return nil, contract.ExitFailure, errors.New("invalid input")
		}
		return deliver(root, store, data)
	case "factory cleanup":
		data, err := io.ReadAll(io.LimitReader(stdin, maxGateBytes+1))
		if err != nil {
			return nil, contract.ExitFailure, errors.New("invalid input")
		}
		ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stop()
		return cleanupCommand(ctx, root, store, data)
	case "factory wait":
		ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stop()
		return waitFor(ctx, root, store, subject, decisionID, timeout, interval)
	case "factory publish":
		ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stop()
		out, code := publishJob(ctx, root, store, subject, yes)
		return out, code, nil
	case "factory auto-pr":
		out, code := autoPR(root, store, subject)
		return out, code, nil
	case "factory autonomous", "factory deploy-log", "factory merge":
		f, err := openReader(root, store)
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		f.useGit(ctx, commandGitTimeout)
		in := io.LimitReader(stdin, maxGateBytes+1)
		var out map[string]any
		switch command {
		case "factory merge":
			ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
			defer stop()
			f.useGit(ctx, commandGitTimeout)
			out, err = f.merge(ctx, subject, yes, anyway)
		case "factory deploy-log":
			out, err = f.deployLog(ctx, in)
		default:
			out, err = f.autonomous(ctx, subject, in)
			if subject == "status" && err == nil && f.store != nil {
				_, incompatible, _ := f.store.ListJobsWithIncompatible()
				var problems []string
				for _, id := range incompatible {
					problems = append(problems, incompatibleJobMessage(id))
				}
				if len(problems) > 0 {
					out["problems"] = problems
				}
			}
		}
		if gitErr := f.repo.gitFailure(); gitErr != nil {
			err = gitErr
		}
		code, id, message := publishFailure(err)
		out["schemaVersion"], out["outcome"] = contract.SchemaVersion, code.Outcome()
		if err != nil {
			out["code"], out["error"] = id, message
		}
		return out, code, nil
	case "factory unbind":
		in, ok := stdin.(*os.File)
		return unbind(root, store, subject, ok && isTerminal(in) && isTerminal(os.Stderr), stdin, os.Stderr)
	}
	if command == "factory transition" || command == "factory oracle" {
		// Its default store is keyed by the Git common directory, not root.
		data, err := io.ReadAll(io.LimitReader(stdin, maxInput+1))
		if err != nil || len(data) > maxInput {
			return nil, contract.ExitFailure, errors.New("invalid input")
		}
		source := chatSource
		if command == "factory oracle" {
			source = oracleSource
		}
		return factoryTransition(ctx, root, store, data, source)
	}
	if args[0] == "analytics" && store == "" {
		// One place per repository, whichever worktree asks.
		if store, err = analyticsStore(root); err != nil {
			return nil, contract.ExitFailure, err
		}
	}
	switch command {
	case "analytics off", "analytics on", "analytics erase", "analytics setup":
		if store == "" {
			return nil, contract.ExitFailure, errors.New("not a repository")
		}
		if command == "analytics setup" {
			return setUpAnalytics(store, dryRun)
		}
		return switchAnalytics(store, args[1])
	}
	if store == "" {
		dir, err := os.UserConfigDir()
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		store = filepath.Join(dir, "nitm", "state", fmt.Sprintf("%x", sha256.Sum256([]byte(root))))
	}
	if args[0] == "roadmap" {
		return roadmaps.RunContext(ctx, root, store, args[1], write)
	}
	if command == "evidence ref" {
		if revision == "" || !contract.ValidRepoPath(ref) {
			return nil, contract.ExitFailure, usage
		}
		h := sha256.New()
		if _, err := io.Copy(h, stdin); err != nil {
			return nil, contract.ExitFailure, err
		}
		ev := contract.NewEvidenceRef(contract.EvidenceKind(kind), ref, fmt.Sprintf("sha256:%x", h.Sum(nil)), revision)
		if ev.Validate() != nil || state.CheckEvidence(root, ev) != nil {
			return nil, contract.ExitFailure, errors.New("invalid evidence")
		}
		return ev, contract.ExitOK, nil
	}
	var data []byte
	if command != "analytics summary" {
		data, err = io.ReadAll(io.LimitReader(stdin, maxInput+1))
		if err != nil || len(data) > maxInput {
			return nil, contract.ExitFailure, errors.New("invalid input")
		}
	}
	switch command {
	case "workflow evaluate":
		// Preview only: user-supplied facts do not authorize a transition.
		input, err := workflow.DecodeInput(bytes.NewReader(data))
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		d, err := workflow.Evaluate(input)
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		return d, d.ExitCode(), d.Validate()
	case "ci resume":
		return runCI(ctx, root, store, data, nil)
	case "tracker preview":
		p, err := syncer.Preview(root, data)
		return p, contract.ExitOK, err
	case "tracker sync":
		return localTrackerSync(root, store, data)
	case "analytics batch":
		s, err := state.Open(store, state.Options{})
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		return observe(s, data)
	case "analytics record", "analytics summary":
		var event struct {
			SchemaVersion int `json:"schemaVersion"`
			state.Event
		}
		if command == "analytics record" {
			if err := contract.Decode(bytes.NewReader(data), &event); err != nil {
				return nil, contract.ExitFailure, err
			}
		}
		open := state.OpenExisting
		if command == "analytics record" {
			open = state.Open
		}
		s, err := open(store, state.Options{})
		if command == "analytics summary" && errors.Is(err, state.ErrNotFound) {
			return boundSummary(state.Summary{}), contract.ExitOK, nil
		}
		if err != nil {
			return nil, contract.ExitFailure, err
		}
		if command == "analytics summary" {
			summary, err := s.Summarize(job)
			if err != nil {
				return nil, contract.ExitFailure, err
			}
			return boundSummary(summary), contract.ExitOK, nil
		}
		return recordEvent(s, event.Event)
	}
	return nil, contract.ExitFailure, usage
}

// boundedSummary keeps CLI output within maxOutput however much history the
// store holds. state.Summarize stays complete; only the response is capped.
type boundedSummary struct {
	state.Summary
	Omitted int `json:"omitted"`
}

func boundSummary(s state.Summary) boundedSummary {
	out := boundedSummary{Summary: s}
	if n := len(s.Counters); n > contract.MaxListItems {
		out.Counters = s.Counters[:contract.MaxListItems]
		out.Omitted = n - contract.MaxListItems
	}
	return out
}
