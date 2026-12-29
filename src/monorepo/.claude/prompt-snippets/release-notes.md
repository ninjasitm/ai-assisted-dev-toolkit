# Generate Release Notes

Generate release notes from git commits.

## Usage

```
/nitm:release-notes web | tag | docs
```

1. **Ask which format** if not given, the scope (whole monorepo, app or package) and the range:

   - **Web**: customers, 200-500 words. Plain language and benefits; no hashes, paths or code.
   - **Git Tag**: tag or release page, 100-300 words. At most 5 bullets, user-facing, upgrade notes only for breaking changes.
   - **Documentation**: `RELEASE_NOTES.md`, 500-2000 words. Per change: commit hash and message, impact, files, benefits.

2. **Gather** with `git log --format="%h|%s|%b|%an|%ad" --date=short` over the range (scope with `-- apps/[APP_NAME]/` or `-- packages/[NAME]/`) and `git diff --stat <start>..<end>`.
3. **Analyze**: group related commits by conventional type and scope.
4. **Write** using the format's shape:

   Web:

   ```markdown
   # What's New in {{PROJECT_NAME}} [Version]
   **Released [Date]**
   [Overview]
   ## Highlights
   ### [Feature]
   ## Improvements
   ## Bug Fixes
   ```

   Git tag:

   ```markdown
   ## [Version] - [Date]
   ### Summary
   ### Key Changes
   - 🚀 ✨ 🐛 🔧
   ### Upgrade Notes
   ```

   Documentation:

   ```markdown
   # Release Notes - [Month Year]
   ## Version: [Version] ([Date])
   ### Summary
   ## [emoji Category] ([Date])
   ### [Title]
   **Commit**: `[hash]` - `[message]`
   **Impact**: [statement]
   #### Changes
   #### Benefits
   ```

   Docs categories: 🚀 Performance, 🎨 UI, 🔒 Security, 🐛 Fixes, ✨ Features, 🔧 Config/Deploy, 📚 Docs.

Include {{ISSUE_TRACKER}} references. Call out breaking changes, check version and date, and include no credentials or internal URLs.
