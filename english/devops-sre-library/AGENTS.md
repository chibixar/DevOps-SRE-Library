# AGENTS.md

Instructions for AI agents (Claude, opencode, or similar) working with this repository.

## What this is

A vendor-neutral DevOps/SRE markdown knowledge library for personal revision and interview
preparation. It is a reference library optimized for density and accuracy, not a tutorial or
onboarding guide. Content assumes an intermediate-to-senior practicing SRE/DevOps engineer as
the reader.

## Directory structure and tiering

```
00-meta/                          index, glossary, study roadmap — no tier structure
interview/<theme>.interview.md       tap-to-reveal Q&A per theme (Obsidian `> [!question]-` callouts)
01-linux-systems/ ... 24-postgresql/   24 numbered theme folders
  <theme>.md                      Tier 1: comprehensive revision doc (ToC + sections)
  <theme>.cheatsheet.md           Tier 2: strict condensation of Tier 1, no prose
  deep-dives/*.deep-dive.md       Tier 3: mastery-level internals, optional, unbounded length
```

Every theme folder has exactly these two top-level files plus an optional `deep-dives/`
subfolder. Do not add extra files to a theme folder beyond what the directory tree specifies
unless the user explicitly asks for an addition — flag a perceived gap rather than silently
expanding scope.

## Content rules when editing or extending this library

1. **Tier 1 files** (`<theme>.md`) are the primary revision document. Structure: `# Theme Name`,
   a `## Table of Contents` with anchor links to every `##` section, then the sections
   themselves. Each section should include (as applicable): a tight conceptual explanation,
   command/config snippets in fenced code blocks, a comparison table where a comparison is the
   natural interview question, a "Gotchas" callout, and a "how this fails in production" note.
   No filler, no marketing language, no "in today's fast-paced world" style prose.

2. **Tier 2 files** (`<theme>.cheatsheet.md`) must be a strict condensation of Tier 1 — derive
   it from Tier 1, don't write it independently, or the two will drift out of sync. No prose
   paragraphs: only term tables, command reference tables, decision tables, and memorized
   numbers (ports, timeouts, limits, defaults). It should fit a quick scroll, a fraction of
   Tier 1's length.

3. **Tier 3 deep-dive files** (`deep-dives/*.deep-dive.md`) only exist for the specific topics
   already listed in the directory tree for that theme — don't invent new deep-dive topics
   without being asked. These go beyond interview depth into internals, worked examples, and
   edge cases. No upper length bound.

4. When updating a Tier 1 file, check whether the corresponding Tier 2 cheatsheet needs the
   same update to stay in sync. They are meant to never drift apart.

5. Keep examples vendor-neutral by default (illustrate with AWS / GitLab CI / Terraform /
   Kubernetes as the common real-world choices, but don't write content that only applies to
   one company's internal setup).

6. `00-meta/index.md` must stay in sync with the theme list — if a theme or deep-dive file is
   added/removed/renamed, update the index's links and the deep-dive index table.
   `00-meta/glossary.md` should gain an entry for any new acronym/term introduced in theme
   content. `00-meta/study-roadmap.md` should only need updates if the overall phase structure
   changes, not for routine content edits.

7. Cross-reference other theme files by relative path when a concept is covered in depth
   elsewhere (e.g. "see `01-linux-systems` for cgroup mechanics") rather than duplicating
   substantial content across themes.

8. **Interview files** (`interview/<theme>.interview.md`, one per theme) are Q&A in collapsed
   Obsidian callouts: `> [!question]- N. Question?`, every answer line prefixed with `>`,
   continuous numbering, sections Warm-up / Core / Deep / Scenario, full answers (not one-liners).
   When a theme fact changes, fix the matching interview answer too.

9. The Russian edition (`russian/devops-sre-library/`) mirrors the English one 1:1: apply every
   content change to both. Technical terms, commands and code stay English.

10. Check version-specific behaviour, limits and prices against official documentation before
    writing them; name the version where it matters.
11. After any generated or bulk edit run `python tools/check.py` from the library root: it must
    report 0 errors. Review new warnings (`--verbose`). Time-sensitive facts are listed in
    `VOLATILE-FACTS.md`; update the row when you change or re-check one.

## What NOT to do

- Do not add placeholder content, "TODO: fill in later" markers, or stub sections — every file
  in this library is expected to be complete, high-quality content at all times.
- Do not restructure the directory tree (rename theme folders, change numbering, move files
  between tiers) without explicit instruction.
- Do not add a certification-tracking angle to `study-roadmap.md` — it is explicitly meant to
  be independent of any specific certification path.
- Do not turn Tier 2 cheatsheets into prose — if something needs a sentence of explanation to
  make sense, it belongs in Tier 1, not Tier 2.
