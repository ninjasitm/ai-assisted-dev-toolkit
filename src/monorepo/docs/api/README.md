# API Documentation

API specifications: `overview.md` (overview and conventions), `authentication.md`, `endpoints/<resource>.md`.

## Documentation Standards

### Endpoint Documentation

Each endpoint documents method and path, description, authentication, request parameters (path, query, body), response format, error responses and examples.

### Example Format

```markdown
## GET /api/{{RESOURCE}}/:id

Retrieve a single {{RESOURCE}} by ID.

### Authentication

Required: Bearer token

### Parameters

| Name | Type | In | Required | Description |
| --- | --- | --- | --- | --- |
| id | string | path | Yes | The {{RESOURCE}} ID |

### Response

**Success (200)** `{ "id": "123", "name": "Example", "createdAt": "2026-01-01T00:00:00Z" }`

**Error (404)** `{ "error": "Not found", "message": "{{RESOURCE}} with id '123' not found" }`
```

## API Versioning

Record the strategy: URL (`/api/v1/resource`), header (`API-Version: 1`) or query (`?version=1`).

## OpenAPI/Swagger

Put `openapi.yaml` or `openapi.json` here and link the interactive docs.
