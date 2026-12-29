# Documentation Templates

Copy a template and replace its `{{PLACEHOLDER}}`s; `/nitm:specify` and `/nitm:plan` do this for you.

## Available Templates

| Template | For | Copy to |
| --- | --- | --- |
| `prd.template.md` | Product outcomes, goals and stable story IDs (full features, multi-phase initiatives) | the feature folder, `prd.md` |
| `feature-spec.template.md` | Feature specification | `apps/web/docs/features/ISSUE-123-NAME/spec.md` |
| `feature-plan.template.md` | Feature implementation plan | `apps/web/docs/features/ISSUE-123-NAME/plan.md` |
| `complex-fix-spec.template.md` | Complex fix specification | `apps/server/docs/fixes/ISSUE-456-NAME/spec.md` |
| `complex-fix-plan.template.md` | Complex fix plan | `apps/server/docs/fixes/ISSUE-456-NAME/plan.md` |
| `monthly-fix-log.template.md` | Monthly fix log | `apps/web/docs/fixes/YYYY-MM.md` |
| `adr.template.md` | Architecture Decision Record (root docs only) | `docs/architecture/0001-decision-title.md` |

## Critical Guidelines

### App-Specific vs Root Documentation

- **In apps/packages:** app-specific features and bug fixes, component implementations, API endpoint changes.
- **In root `docs/`:** architecture decisions affecting multiple apps, deployment pipelines, cross-app integration, monorepo tooling.
- **❌ Never put app-specific docs in root `docs/`.**

See `.github/instructions/documentation.instructions.md` for full guidelines.
