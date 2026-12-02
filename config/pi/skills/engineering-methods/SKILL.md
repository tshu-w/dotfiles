---
name: engineering-methods
description: "Routing skill for engineering workflow methods across three upstream packs (backnotprop/pstack, mattpocock/skills, addyosmani/agent-skills). Use for non-trivial software engineering decisions: verification loops, code archaeology, blast-radius analysis, intent grilling, specs, task breakdown, architecture, domain modeling, TDD, debugging, code review, security, performance, CI/CD, migration, and release readiness. Do not use for trivial edits, casual chat, or pure tool usage."
---

# Engineering Methods (Router)

Three upstream packs (priority order when overlapping):

1. `backnotprop/pstack` — execution rigor: verification loops, code archaeology, multi-model comparison, blast-radius analysis, adversarial review, engineering principles.
2. `mattpocock/skills` — upfront framing: requirements grilling, domain modeling, deep modules, specs, issue-driven implementation.
3. `addyosmani/agent-skills` — lifecycle checklists: security, performance, CI/CD, migration, release, frontend, observability, source-cited research.

## How to use

1. Match the task in *Triggers* or the pack indexes below.
2. Resolve the package dir and read the leaf `SKILL.md` in full before applying or citing it.
3. Briefly name any sub-skill you apply (e.g., `Using pstack/blast-radius`) so the user learns the catalog; if a high-value sub-skill fits the current task without being run, mention it in one line.

## Locate packages

```bash
for repo in "backnotprop/pstack" "mattpocock/skills" "addyosmani/agent-skills"; do
  for base in "$HOME/.config/pi/git" "$HOME/.local/share/pi/git" "$HOME/.pi/agent/git" "$PWD/.pi/git"; do
    p="$base/github.com/$repo"
    [ -d "$p/skills" ] && echo "$repo => $p" && break
  done
done
```

Missing repo: `pi install git:github.com/<owner>/<repo>`.

## Triggers

- Project lacks reliable self-verification → `pstack`: `create-verification-skill` / `maintain-verification-skill`
- Unfamiliar code or unclear history → `pstack`: `how` / `why` / `teach`
- Noisy or underspecified ask → `pstack`: `in-your-own-words` / `sharpen`, or `matt`: `grill-with-docs` / `grill-me`
- Module boundaries, competing designs, risky refactors → `pstack`: `architect` / `arena` / `blast-radius`, or `matt`: `codebase-design` / `domain-modeling`
- Defect debugging or 2+ failed fixes on one assumption → `pstack`: `principle-fix-root-causes` / `principle-attack-the-premise`, or `matt`: `diagnosing-bugs`
- Verifying completion, auditing numbers, PR review → `pstack`: `principle-prove-it-works` / `show-me-your-work` / `benchmark-checklist` / `interrogate`
- Cross-session planning, specs, issue-driven implementation → `matt`: `wayfinder` / `to-spec` / `to-tickets` / `implement`
- Security, performance, CI/CD, migration, release, frontend, observability → `addy`
- English technical docs or prose cleanup → `pstack`: `technical-writing` / `unslop`

## Poteto — `backnotprop/pstack`

Paths: `skills/<entry>/SKILL.md`.

- **Understand & align:** `how` (runtime mechanics), `why` (git/PR/doc history), `teach` (`how`+`why` explanation), `in-your-own-words` (restate problem), `recall` (prior transcripts), `reframe`, `sharpen`.
- **Design & compare:** `architect` (types/boundaries, uses `arena`), `arena` (competing designs), `blast-radius` (change impact), `statechart` (state transitions), `swarm` (parallel subagents).
- **Verify & review:** `create-verification-skill` / `maintain-verification-skill`, `create-formal-verification-skill` / `maintain-formal-verification-skill` (TLA+/Lean), `interrogate` (adversarial review), `show-me-your-work` (runtime proof), `benchmark-checklist`, `tdd`, `correct`, `reflect`.
- **High-frequency principles (`skills/principle-*`, 24 total):**
  - `principle-prove-it-works` — verify against the real artifact before declaring done.
  - `principle-fix-root-causes` — fix at the first point of failure.
  - `principle-attack-the-premise` — test the assumption after 2+ failed fixes.
  - `principle-boundary-discipline` — validate at boundaries; trust internal types.
  - `principle-subtract-before-you-add` — delete dead weight before adding.
  - `principle-laziness-protocol` — prefer the smallest change over new abstractions.
  - `principle-explain-the-number` — identify what limits a measured metric.
  - `principle-encode-lessons-in-structure` — enforce recurring rules via lint/script, not prose.
- **Code, prose & setup:** `typescript-best-practices`, `no-comments`, `technical-writing`, `unslop`, `setup-pstack`, `automate-me`.

## Matt — `mattpocock/skills`

Paths: `skills/<entry>/SKILL.md`.

- **Flow / setup:** `engineering/ask-matt`, `engineering/setup-matt-pocock-skills`.
- **Idea → spec → implement:** `engineering/grill-with-docs`, `productivity/grill-me`, `engineering/wayfinder`, `engineering/to-spec`, `engineering/to-tickets`, `engineering/implement`, `engineering/prototype`, `engineering/research`.
- **Architecture / domain:** `engineering/codebase-design`, `engineering/domain-modeling`, `engineering/improve-codebase-architecture`.
- **Verify / review:** `engineering/tdd`, `engineering/diagnosing-bugs`, `engineering/code-review`, `engineering/triage`.

## Addy — `addyosmani/agent-skills`

Paths: `skills/<entry>/SKILL.md`.

- **Upstream:** `interview-me`, `idea-refine`, `spec-driven-development`, `planning-and-task-breakdown`.
- **Implementation:** `incremental-implementation`, `context-engineering`, `source-driven-development`, `doubt-driven-development`, `api-and-interface-design`, `frontend-ui-engineering`.
- **Verification:** `test-driven-development`, `browser-testing-with-devtools`, `debugging-and-error-recovery`, `code-review-and-quality`, `code-simplification`, `security-and-hardening`, `performance-optimization`.
- **Delivery:** `git-workflow-and-versioning`, `ci-cd-and-automation`, `shipping-and-launch`, `deprecation-and-migration`, `documentation-and-adrs`, `observability-and-instrumentation`.

## Maintenance

Re-sync indexes after upstream updates. Deliberately excluded: Matt's `deprecated/`, `in-progress/`, `misc/`, `personal/`; Poteto's `poteto-mode`, `poteto-help`, `bro`, `ketchup*`, `make-bot-ui`.
