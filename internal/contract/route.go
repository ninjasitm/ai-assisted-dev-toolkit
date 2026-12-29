package contract

// Route is the workflow route selected by FR-2 routing precedence. The
// precedence rules themselves belong to the workflow service.
type Route string

const (
	RouteResume         Route = "resume"          // 1: existing compatible job
	RouteAmend          Route = "amend"           // 2: changed approved outcome or scope
	RouteSuppliedTask   Route = "supplied_task"   // 3: supplied-only executable task
	RouteExplore        Route = "explore"         // 4: brainstorm, grill-me, then classify
	RouteFixMaintenance Route = "fix_maintenance" // 5: bounded fix or routine maintenance
	RoutePlanOnly       Route = "plan_only"       // 6: confirmed plan-only
	RouteFullFeature    Route = "full_feature"    // 7: PRD, Spec, Plan
	RouteAdjustment     Route = "adjustment"      // 8: outcome definition, Spec, Plan
	RouteOther          Route = "other"           // 9: outcome definition, Spec, Plan
)

// Valid reports whether r is a defined route.
func (r Route) Valid() bool {
	switch r {
	case RouteResume, RouteAmend, RouteExplore, RouteSuppliedTask, RouteFixMaintenance,
		RouteFullFeature, RouteAdjustment, RoutePlanOnly, RouteOther:
		return true
	}
	return false
}

// ReworkClass classifies user-directed rework (checkpoint R).
type ReworkClass string

const (
	ReworkRepair       ReworkClass = "repair"        // reopens implementation only
	ReworkPlanChange   ReworkClass = "plan_change"   // reopens Plan
	ReworkSpecChange   ReworkClass = "spec_change"   // reopens Spec
	ReworkIntentChange ReworkClass = "intent_change" // reopens intake
)

// Valid reports whether c is a defined rework class.
func (c ReworkClass) Valid() bool {
	switch c {
	case ReworkRepair, ReworkPlanChange, ReworkSpecChange, ReworkIntentChange:
		return true
	}
	return false
}
