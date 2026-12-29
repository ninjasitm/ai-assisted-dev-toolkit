---
name: logging
description: Comprehensive logging standards for applications including structured logging, log levels, message formatting, and observability guidelines
version: 1.0.0
author: "{{PROJECT_NAME}} Team"
applies_to:
  - "**/*.{{FILE_EXTENSION}}"
  - "services/**/*"
  - "api/**/*"
  - "packages/**/*"
  - "apps/**/*"
---

# Logging Standards

## Rules

- All logs are structured (JSON-serializable): a fixed message plus fields, never string interpolation, f-strings or printf formatting. Details go in separate fields.
- Message format is `[SERVICE_OR_CLASS]: MESSAGE` with the actual class or service name, not `[Service]` or a technology such as `REDIS:`. One bracketed tag only: never `[App:name] [Source]:`. The app or package name goes in a field (see Monorepo below).
- Messages are specific and actionable, in present tense.
- Use the shared logging package (see below), never bare `console.log`.
- Include request context (request, user, session and trace IDs). Generate a correlation ID per request, pass it in the `X-Correlation-ID` header, propagate it through async and downstream calls, and log it everywhere. With OpenTelemetry, add the active span's `traceId` and `spanId`.
- Log at boundaries (API, database, external services). Avoid expensive work in log statements (guard with `isDebugEnabled()`). No per-item logging in tight loops or hot paths; log a summary.
- Errors carry message, stack, error code, business identifiers, request ID and, where relevant, `retryable` and attempt number. Redact the message and stack before logging, since exception text can carry secrets; the Never log rules apply to them. Tag security failures with a category for alerting.
- Centralize logs (for example Datadog or Sentry) and alert on error rates and security events.

## Levels

| Level | Use |
| --- | --- |
| ERROR | Failure needing attention: unhandled exception, failed critical operation |
| WARN | Unexpected but recovered: retry, deprecation, rate limit |
| INFO | Significant events: requests, job start and completion, config changes |
| DEBUG | Diagnostics: values, paths, timing |
| TRACE | Loop iterations, method entry and exit |

DEBUG and TRACE output is removed or disabled in production.

## Never log

Never log passwords or secrets, API keys or tokens, certificates, session cookies, internal credentials, full card numbers, social security numbers, personal health information, or personal details beyond user IDs.

Mask what must appear: `jo***@example.com`, `****-****-****-1234`.

```typescript
// Allowlist: only named fields are logged; tokens, cookies and credentials are never copied
const SAFE_FIELDS = ["userId", "orderId", "requestId"] as const;
const safe = Object.fromEntries(SAFE_FIELDS.filter((k) => k in data).map((k) => [k, data[k]]));
logger.info("[UserService]: Updating user profile", { ...safe, card: "****" + String(data.cardNumber ?? "").slice(-4) });
```

## Example

```typescript
import { createLogger, redact } from "@{{PROJECT_NAME}}/logging";

const logger = createLogger("{{APP_NAME_1}}");
try {
  await processPayment(order);
} catch (err) {
  const error = err as Error & { code?: string };
  logger.error("[PaymentService]: Payment processing fails", {
    errorCode: error.code,
    message: redact(error.message),
    stack: redact(error.stack ?? ""),
    orderId: order.id,
    requestId: context.requestId,
  });
}
```

Same shape elsewhere: structlog `logger.info("[UserService]: Creating user", user_id=user.id)`; .NET `using (_logger.BeginScope(new Dictionary<string, object> { ["OrderId"] = order.Id })) _logger.LogInformation("[PaymentService]: Accepting payment");`; Go `logger.Info("[UserService]: Creating user", zap.String("userId", user.ID))`.

## Monorepo

- Every log carries its app or package name as a field (`app` or `package`). The shared logger sets it in `base`, so call sites do not repeat it.
- Log all inter-app communication. Use the same correlation ID across apps and packages for cross-app requests: pass it in the `X-Correlation-ID` header and log it as a field. The logger already carries the caller's `app`; name the target with `downstreamApp`:

```typescript
logger.info("[ApiClient]: Calling downstream app", { downstreamApp: "{{APP_2}}", correlationId });
```

- Levels: error for database, API and cross-app call failures; warn for deprecations and version mismatches; info for startup (log package versions on init) and cross-app communication; debug for cross-package calls and state.
- Per-app log levels. Track cross-app metrics.
- Do not mix log formats across apps.

## Shared logger package

Apps log through the shared package `packages/logging`, which exports `createLogger` and `redact` (masks secrets and personal data in exception text) and sets the app or package field, so call sites do not repeat it.

## Configuration

`LOG_LEVEL=info`, `LOG_FORMAT=json|pretty`, `LOG_DESTINATION=stdout|file|service`, `LOG_SERVICE_URL=`.

Tests assert the logger call: message prefix and key fields.
