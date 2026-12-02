---
"@saltfishpr/opencode-tokenspeed": patch
---

Show each session's own tokens per second during tool execution, and keep concurrent sessions isolated.

A step with output but no streamed deltas, such as a step that only writes tool arguments, now records its exact token rate when it ends. The indicator falls back to that rate before the previous turn's average, so a subagent that has not finished a turn yet stops showing `- tok/s`. All rate state stays keyed per session, so a main conversation and its subagents never share or inherit each other's numbers.
