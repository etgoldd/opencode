# @opencode/core

Core runtime services for OpenCode.

## Tool analytics

Run `/log-toolcalls` in the UI to toggle logging for the current session. Logging starts off, applies to subsequent turns and resets when the server restarts. The command runs locally without calling the model.

- `/log-toolcalls on` enables logging. Reports default to `tool-analytics/<session>/<prompt>/` in the OpenCode server's data directory.
- `/log-toolcalls on "my reports"` chooses an output root relative to the session directory. Absolute paths also work.
- `/log-toolcalls off` stops logging future turns and leaves existing reports in place.

**Treat reports as sensitive.** Raw tool arguments, results and skill instructions can contain credentials and source code. Keep the folder outside version control. Names and purpose descriptions can still contain sensitive information. Delete old reports manually.

Start with `report.json`. Each call's `payload` points to a file relative to that report. When `visibleResult` is absent, use the original result's content. Raw results reflect what reached OpenCode before generic truncation. A tool can impose its own limits earlier.

- `purposeSource` distinguishes model annotations, existing descriptions, inherited script objectives and inferred labels.
- `duplicateOf` and `duplicateResultOf` are zero-based indexes into `calls`. Repeats may be intentional.
- Text estimates use roughly four characters per token. Nested Code Mode calls contribute to the outer script's result only. Skill loads can also be tool results, so avoid adding skill totals to tool totals.
- `cumulativeContextTokens` estimates how often the call's arguments and results appear in later requests within this turn. Use step usage for provider totals and cache counts. Definition estimates describe the prepared request before provider-specific encoding.
