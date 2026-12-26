# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.64] - 2026-12-25

### Changed

- **The review prompt texts live in their own module.** The system prompt rules and guidance moved from `src/pr/reviewer.ts` to `src/pr/review_prompt.ts`. What is sent to the model is unchanged.
- **The text of a review is built in its own module.** Comment bodies, the review summary and the failure note moved from `src/services/review.ts` to `src/services/review_text.ts`. What gets posted is unchanged.
- **Each command's help lives in its own file.** The command registry's flag groups moved to `src/cli/commands/registry/flags.ts` and every command's spec to its own file in that folder. `src/cli/commands/registry.ts` keeps the types, the command order and the lookups. Help, accepted flags and the command reference are unchanged.
- **Storing the findings of a review round has its own module.** It moved from `src/services/review.ts` to `src/services/review_findings.ts`, with tests of its own. The findings that are stored are unchanged.
- **A pull request read from GitHub has one type.** Every read of a single pull request goes through `getPull()` in `src/github/pull.ts`, which returns a typed `GitHubPull`, so the code no longer casts each field it reads. The request and the values read are unchanged.

### Added

- **The dashboard's design audits see filled pages.** The sample panel they run on now has data for every listed page, and a page that shows an empty state instead fails the run.
