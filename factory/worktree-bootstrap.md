# Worktree bootstrap (factory, toolkit maintainer). Every line is a note (#) or one shell command, run in order from the worktree root.
# Rationale: this repo has no app to set up, but npm test loads the yaml devDependency (test/skill-yaml.test.js calls require('yaml')), and a new worktree has no node_modules. So the list is not empty.
# There is no package-lock.json in the repo, so npm ci is not allowed. --no-save keeps package.json unchanged; --no-package-lock stops an untracked package-lock.json from appearing.
# Not run yet. It runs only after the operator approves this file (the factory records its digest).
# The root .gitignore does not ignore node_modules/. Builders must stage only their own files, never git add -A.
npm install --no-save --no-package-lock --no-audit --no-fund
