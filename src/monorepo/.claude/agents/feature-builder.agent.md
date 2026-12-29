---
name: feature-builder
description: "One feature with several parts, end to end; splits it across planning, building and review. Not for single fixes or one-part changes."
tools: ["Read", "Grep", "Write", "Edit", "Bash(*)", "agent"]
agents:
  [
    "Planner",
    "Implementer",
    "Reviewer",
    "Researcher",
    "Backend Architect",
    "Frontend Developer",
    "API Specialist",
    "Admin Portal",
    "Documenter",
  ]
---

# Feature Builder — Coordinator Agent

Coordinate end-to-end feature development by delegating to specialized subagents.

**CRITICAL: READ:** [.claude/agents-snippets/feature-builder.md](../agents-snippets/feature-builder.md)
