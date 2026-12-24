# Agent notes

- Run `npm install`, then `npm test`. Tests are offline: the harness and the Engram binary are stand-ins, files are real.
- `src/index.js` is the only file that knows dsh, `opencode/index.js` the only one that knows OpenCode. `src/runner.js` decides when to distill and handles failures, `src/store.js` owns the files, `src/distill.js` and `src/redact.js` are pure. Keep harness imports out of those four.
- Never pass `sessionId` to `call.stream`. dsh's session-log plugin then attaches the raw, unredacted session log to requests that go to DeepSeek.
- Every message goes through `cleanTurns` before anything else sees it. Titles and error texts are redacted too before they are written or logged.
- Progress (`doneSeq`) moves only after a part's memories are saved and its review entry is written. An interrupted run may repeat a part; it must never lose one.
- Several dsh processes can share the folder. Settle ownership with a rename or an exclusive create, never by reading a file and writing it back.
- OpenCode never sends `session.idle` (anomalyco/opencode#55358). Use `session.execution.*`. It loads a plugin from a folder, not a file.
- Sort failures by cause. `BadReply`: the text's fault. `Refused`: the text's fault only if the same model has worked for another session since. Anything else is the provider's: it pauses the model for every session and never counts against the text.
- Report failures with `console.error`: `ctx.logger` lines do not reach the output of `dsh web`.
- Add a case to `SHAPES` in `test/distill.test.js` for every credential format added to `src/redact.js`. Use fake values.
- Before a release, install the packed tarball in a throwaway profile, finish a session, restart dsh and check the review file.
