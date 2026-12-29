---
applyTo:
  - "prisma/**"
  - "**/migrations/**"
  - "**/*.prisma"
---

Read and follow [prisma-migrations](../rules-snippets/prisma-migrations.md) when changing the database schema.

- Follow {{DATABASE_SYNC_RULE}} and apply migrations to the dev database before committing.
