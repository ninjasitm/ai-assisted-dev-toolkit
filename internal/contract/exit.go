package contract

// ExitCode is the stable process exit status of noninteractive engine
// commands, including CI continuation.
type ExitCode int

const (
	// ExitOK: successful reconciliation or permitted continuation.
	ExitOK ExitCode = 0
	// ExitFailure: execution, validation or integrity failure.
	ExitFailure ExitCode = 1
	// ExitWaiting: waiting for a recoverable external prerequisite.
	ExitWaiting ExitCode = 2
	// ExitDecisionRequired: human decision or authorization required.
	ExitDecisionRequired ExitCode = 3
	// ExitRefused: refused operation outside applicable authority.
	ExitRefused ExitCode = 4
)

// Valid reports whether c is one of the five defined exit codes.
func (c ExitCode) Valid() bool { return c >= ExitOK && c <= ExitRefused }

// Outcome returns the outcome that maps to c, or OutcomeFailure for an
// undefined code.
func (c ExitCode) Outcome() Outcome {
	switch c {
	case ExitOK:
		return OutcomeOK
	case ExitWaiting:
		return OutcomeWaiting
	case ExitDecisionRequired:
		return OutcomeDecisionRequired
	case ExitRefused:
		return OutcomeRefused
	default:
		return OutcomeFailure
	}
}

// Outcome classifies a decision. It maps one-to-one onto ExitCode.
type Outcome string

const (
	OutcomeOK               Outcome = "ok"
	OutcomeFailure          Outcome = "failure"
	OutcomeWaiting          Outcome = "waiting"
	OutcomeDecisionRequired Outcome = "decision_required"
	OutcomeRefused          Outcome = "refused"
)

// Valid reports whether o is a defined outcome.
func (o Outcome) Valid() bool {
	switch o {
	case OutcomeOK, OutcomeFailure, OutcomeWaiting, OutcomeDecisionRequired, OutcomeRefused:
		return true
	}
	return false
}

// ExitCode returns the exit code for o. Undefined outcomes fail closed with
// ExitFailure.
func (o Outcome) ExitCode() ExitCode {
	switch o {
	case OutcomeOK:
		return ExitOK
	case OutcomeWaiting:
		return ExitWaiting
	case OutcomeDecisionRequired:
		return ExitDecisionRequired
	case OutcomeRefused:
		return ExitRefused
	default:
		return ExitFailure
	}
}
