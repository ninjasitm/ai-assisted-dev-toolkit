# Features Documentation

One folder per feature, `{{ISSUE_ID}}-FEATURE-NAME/` (tracker ID plus kebab-case name, such as `ISSUE-123-user-authentication/`), holding `spec.md`, `plan.md` and any diagrams or examples.

## Creating Feature Documentation

Use `/nitm:specify` and `/nitm:plan`, or copy the templates:

```bash
mkdir -p docs/features/{{ISSUE_ID}}-FEATURE-NAME
cp templates/feature-spec.template.md docs/features/{{ISSUE_ID}}-FEATURE-NAME/spec.md
cp templates/feature-plan.template.md docs/features/{{ISSUE_ID}}-FEATURE-NAME/plan.md
```

Update both as requirements, implementation details and decisions change.

## Index of Features

### Active Features

- [{{ISSUE_ID}}-FEATURE-NAME]({{ISSUE_ID}}-FEATURE-NAME/) - Brief description

### Completed Features

- [{{ISSUE_ID}}-COMPLETED-FEATURE]({{ISSUE_ID}}-COMPLETED-FEATURE/) - Brief description

### Deprecated Features

- [{{ISSUE_ID}}-DEPRECATED-FEATURE]({{ISSUE_ID}}-DEPRECATED-FEATURE/) - Deprecated on {{DATE}}

---

**Last Updated**: {{DATE}}
