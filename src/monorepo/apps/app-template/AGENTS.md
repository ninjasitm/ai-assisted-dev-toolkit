# AGENTS.md - {{APP_NAME}} App

**Type:** {{APP_TYPE}}
**Framework:** {{APP_FRAMEWORK}}
**Port:** {{APP_DEV_PORT}}

## Overview

{{APP_DESCRIPTION}}

## Structure

```
apps/{{APP_NAME}}/
├── src/
│   ├── {{APP_SRC_STRUCTURE}}
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
├── public/
├── package.json
└── AGENTS.md
```

## Tech Stack

- **Framework:** {{APP_FRAMEWORK}}
- **Language:** TypeScript
- **Styling:** {{APP_STYLING}}
- **State:** {{APP_STATE_MANAGEMENT}}
- **Testing:** {{TEST_FRAMEWORK}}

## Commands

```bash
# Development
{{PACKAGE_MANAGER}} dev --filter={{APP_NAME}}

# Build
{{PACKAGE_MANAGER}} build --filter={{APP_NAME}}

# Test
{{PACKAGE_MANAGER}} test --filter={{APP_NAME}}

# Lint
{{PACKAGE_MANAGER}} lint --filter={{APP_NAME}}
```

## Component Patterns

```{{APP_COMPONENT_EXTENSION}}
{{APP_COMPONENT_TEMPLATE}}
```

## State Management

```typescript
{{APP_STATE_PATTERN}}
```

## API Integration

```typescript
{{APP_API_PATTERN}}
```

## Shared Package Usage

```typescript
// Import from shared packages
import { Component } from "@{{PROJECT_NAME}}/ui";
import { formatDate } from "@{{PROJECT_NAME}}/utils";
import type { User } from "@{{PROJECT_NAME}}/types";
```

## Environment Variables

```bash
# .env.local
{{APP_ENV_EXAMPLE}}
```

## Testing

### Unit Tests

```typescript
{{APP_UNIT_TEST_EXAMPLE}}
```

### E2E Tests

```typescript
{{APP_E2E_TEST_EXAMPLE}}
```

## Deployment

- **Platform:** {{APP_DEPLOY_PLATFORM}}
- **Command:** `{{PACKAGE_MANAGER}} deploy:{{APP_NAME}}`

## Clarification & Alignment Guidelines

- Stop and ask when acceptance criteria, inputs or outputs are unclear. Flag conflicts between the prompt, code and docs before writing code. State assumptions and get them validated before high-impact changes.
- Suggest a simpler or better path; flag debt, anti-patterns and broken architecture rules. Ask before adding or upgrading dependencies.
- Surface edge cases, failure states and security risks and ask how to handle them. Ask before changing anything outside the task's scope. Warn immediately if a change breaks backward compatibility or an API.
- Ask with numbered options and their trade-offs, or a fill-in-the-blank block for missing data.

## Documentation Requirements

Documentation updates are **mandatory before committing**; full checklist in [`.github/instructions/documentation.instructions.md`](../../.github/instructions/documentation.instructions.md).

- Feature spec/plan in `docs/features/` exists and is current
- `docs/api/` covers API surface changes
- `README.md` covers setup, command and env var changes
- If the monorepo has a `docs` app, update its pages and navigation

### If This App IS the Docs App

If `{{APP_NAME}}` is the monorepo's documentation site, every new or changed feature in **any** app or package needs a page update and sidebar/navigation entry here, previewed locally (`{{PACKAGE_MANAGER}} dev --filter={{APP_NAME}}`) and committed in the same commit/PR as the code.

## Related

- [Root AGENTS.md](../../AGENTS.md) - Monorepo context
- [README.md](README.md) - App documentation
