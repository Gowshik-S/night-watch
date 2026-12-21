# Decisions

## Open

| # | Decision | Options | Notes |
|---|---|---|---|
| 1 | AI model | Anthropic API key, a Claude plan in Tirion, or a local model | Model usage is paid by me unless local. Set a spending limit either way |
| 2 | Morning report delivery | Discord, email, one-page dashboard, or printed on paper | A printed report is memorable for the Best Morning Report bonus |
| 3 | Repo name | `night-watch` or another name | Must be created during the hackathon |
| 4 | License | Apache-2.0 or MIT | Omega uses Apache-2.0 |
| 5 | Staging copy of QuillPrint | Make one later, or stay on the demo shop only | Needed only for phase 10 and live QuillPrint actions |

## Made

| Decision | Reason |
|---|---|
| Solo entry | My choice |
| Idea: attack or real rush, plus trap, Tirion fix and staged key rotation | Based on a real problem from running a print platform |
| IAM role granting is **out** | Too close to my college project, and it doesn't suit overnight work |
| QuillPrint code stays private | Business reasons. The public repo has a new demo shop instead |
| The demo shop is a labelled QuillPrint test copy | Shows the real use case; new code and fake data only, with a "Test copy" badge and footer on every page |
| AI recommends, plain code acts | A wrong AI answer can never cause damage by itself |
| Omega is installed inside the project, not globally | The global install needs a folder that isn't writable; never use admin rights for it |
| Live dashboard is **in**: 2D, read-only, local only, built fresh | Makes the video and the pipeline easy to follow; no buttons, so the 6-hour run stays untouched; 3D only as final polish |
| Tirion writes the project's code | Event rule, and I want to build it myself. Claude is listed for planning |
