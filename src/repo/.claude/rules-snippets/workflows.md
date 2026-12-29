# Workflows

Commands are the project's own (see the command placeholders in README). Leave out a line for a command the project doesn't have.

## Development

- **Start dev server:** `{{DEV_COMMAND}}` (port {{DEV_PORT}})
- **Build:** `{{BUILD_COMMAND}}`
- **Type check:** `{{CHECK_TYPES_COMMAND}}`

## Testing

- **Unit tests:** `{{TEST_COMMAND}}`
- **Coverage:** `{{TEST_COVERAGE_COMMAND}}`
- **E2E tests:** `{{E2E_COMMAND}}`

## Code quality

- **Lint:** `{{LINT_COMMAND}}`
- **Format:** `{{FORMAT_COMMAND}}`

## Environment variables

| Variable        | Purpose            | Required |
| --------------- | ------------------ | -------- |
| `{{ENV_VAR_1}}` | {{ENV_VAR_1_DESC}} | Yes      |
| `{{ENV_VAR_2}}` | {{ENV_VAR_2_DESC}} | No       |
