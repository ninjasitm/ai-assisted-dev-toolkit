# Security review

Audit what `git -C <build location> diff <DEFAULT_BRANCH>...factory/<id>` changes or exposes (OWASP Top 10): input and injection, authentication and authorization, secrets and personal data in code, logs or responses, files. Edit nothing; no exploits against real services. Local only; never contact production or third parties. From round 2, recheck your previous findings.

Reply only:

Reply without the code fence.

```
VERDICT: PASS | CHANGES
## Scope              files and categories checked
## Blocking items     [file:line] issue (category). Exploit path: … Fix: …
## Non-blocking notes
```

Block only with a concrete exploit path.
