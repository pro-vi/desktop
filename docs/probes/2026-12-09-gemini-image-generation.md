# Gemini image generation on the one-shot engine: live probes

Gemini image generation (ADR 0019) was run live on 2026-12-09 (PST; 2026-12-10 UTC), with the maintainer's consent for these probes and inside the limits they set: one separate Agentify instance, at most 12 image generations, at least 90 seconds between two generations and 5 seconds between two page loads, one Gemini tab at a time, and a stop at any sign-in page, rate-check page or CAPTCHA. Nine generations were made. None of those pages appeared.

The prompts were prompts 1 to 3, each a 16:9 illustration request of 360 to 390 characters; one plain prompt of this session's (a watercolor of a red bicycle against a white picket fence); and one reference-image request: an image attached as the reference, with a prompt asking for its subject in a new pose. A second plain prompt of this session's (a watercolor of a lighthouse on a rocky shore at dusk) was used once after download captures began taking turns, a third (a watercolor of a red fishing boat at a pier in fog) once after captures began dropping other tabs' downloads, and a fourth (a watercolor of a hot air balloon over green hills) once on the final code.

## Runtime

- Agentify Desktop run unpackaged from the branch, Electron 39.6.0, with the Chrome backend (`chrome-cdp`, isolated profile), Google Chrome 158.0.8127.108. Google refuses sign-in inside Electron's own browser, so the Electron backend was not tried.
- A separate instance with its own state folder, signed in to a Google AI Ultra account. Its picker offered "Auto", "Everyday help" (4 Hydrogen), "Deeper analysis" (4 Neon, the selection at the start), "Code & complex work" (4 Carbon) and a "Thinking level" submenu.
- From instance 3 on, the instance was started with `AGENTIFY_DESKTOP_SHOW_TABS=true` (see "A hidden tab takes no clicks").
- Every run went through public MCP: `agentify_image_gen` with `model: "gemini"` and key `gemini-images`, from a stdio MCP server started from the branch.

## Reading the page before any engine code

Before writing the image path, the page was read through Chrome's debugging port with a script, not the engine:

- The tools button ("Upload & tools") opened a menu of `gem-menu-item` elements: "Upload files", "Add from Drive", "More uploads", "Search Google", "Create image", "Create video", "Create music", "Canvas", "More tools". "Create image" is a `menuitemcheckbox`; its `aria-checked` read `true` once the tool was on. Another browser signed in to the same account had shown a shorter menu the same day ("Files", "Avatar", "More uploads", "Search Google", "Create image", "More tools").
- With the tool on, the composer's placeholder read "Describe your image" and a chip showed whose close control was labelled "Deselect Images" (another browser signed in to the same account: "close Images"). Both stayed while two lines were typed. Turning the tool on moved the page to `gemini.google.com/image`. The empty composer's placeholder read "Ask Gemini" on most loads and "Type @ for connectors, skills and more" on one.
- An attached JPEG showed as a thumbnail chip with no text; its file name was only in the tooltip that `aria-describedby` points to.
- Generation 1 (the bicycle prompt), sent by the script at 20:03:58: the answer turn showed "Creating your image with Nano Banana 3" at 2 s, then progress headlines ("Refining bicycle posture and lighting"). At 32 s the turn held `single-image > img.image` with an empty `src` and natural size 0×0, the "Download full size image" control, and the stop control still showing. At 34 s the stop control was gone, the image had loaded (2720×1530 on the page) and the answer bar (`message-actions`) showed. The answer's text was only control labels ("Edit"), plus a promotion banner ("Editing is now more precise than ever…") outside the answer body.
- "Download full size image" started a `blob:` download named `Gemini_Generated_Image_<id>.jpeg` 1.5 s after the click: 3,881,430 bytes, a 2720×1530 JPEG. Before the click the page had fetched `gg-dl` and `rd-gg-dl` URLs on googleusercontent hosts.

## Runs

| Run | Prompt | Code | Mode | Outcome | Seconds | Saved file | Pixels | Bytes | Download | Image model |
|---|---|---|---|---|---:|---|---|---:|---:|---|
| `36dd18ed` | prompt 1 | working tree before `fa08aad` | page (Deeper analysis) | `image_tool_not_found` before typing; nothing sent (see below) | 9.6 | – | – | – | – | – |
| `ad55e58e` | prompt 1 | `14c54e6` | page (Deeper analysis) | **success** | 50.9 | `Gemini_Generated_Image_4lnlzn4lnlzn4lnl.jpeg` | 2720×1530 | 2,965,388 | 1.44 s | Nano Banana 3 |
| `f4385403` | prompt 2 | `14c54e6` | page (Deeper analysis) | `image_tool_not_confirmed` before typing; nothing sent (see below) | 4.0 | – | – | – | – | – |
| `5703d6c8` | prompt 2 | `00fbfd8` | page (Deeper analysis) | **success** | 47.1 | `Gemini_Generated_Image_t9g56rt9g56rt9g5.jpeg` | 2720×1530 | 3,224,262 | 1.56 s | Nano Banana 3 |
| `2b02eb44` | prompt 3 | `00fbfd8` | page (Deeper analysis) | **success** | 64.9 | `Gemini_Generated_Image_6mg7d56mg7d56mg7.jpeg` | 2720×1530 | 3,110,514 | 1.44 s | Nano Banana 3 |
| `f18c9242` | reference image, new pose | `00fbfd8` | page (Deeper analysis) | **success**; the reference matched by its file name, read from its tooltip | 52.6 | `Gemini_Generated_Image_6nyf9c6nyf9c6nyf.jpeg` | 2720×1530 | 2,872,588 | 1.87 s | Nano Banana 3 |
| `c97ced69` | prompt 1 | `00fbfd8` | `fast` (Everyday help, 4 Hydrogen) | **success** | 35.2 | `Gemini_Generated_Image_nuha21nuha21nuha.jpeg` | 2720×1530 | 2,947,684 | 1.57 s | Nano Banana 3 |
| `b33decd9` | lighthouse (plain) | `3005272` | page (Deeper analysis) | **success** | 46.7 | `Gemini_Generated_Image_eoly22eoly22eoly.jpeg` | 2720×1530 | 3,639,716 | 1.74 s | Nano Banana 3 |
| `6a54cdd6` | fishing boat (plain) | before `16c1252` (see below) | page (Deeper analysis) | **success** | 42.1 | `Gemini_Generated_Image_dtxfspdtxfspdtxf.jpeg` | 2720×1530 | 2,904,761 | 1.75 s | Nano Banana 3 |
| `0033eee7` | hot air balloon (plain) | `6133240` | page (Deeper analysis) | **success** | 38.1 | `Gemini_Generated_Image_vvqnlnvvqnlnvvqn.jpeg` | 2720×1530 | 3,218,740 | 1.57 s | Nano Banana 3 |

"Seconds" is the MCP call from start to return; "Download" is from the click on the full-size control to the completed file. Each success ended `success` with an `image-output` completion receipt, one image in `outputManifest.images` whose width and height (read from the saved file) matched `sips`, the same SHA-256 in the record as the file on disk, `answerSettings.imageModel: "Nano Banana 3"`, complete prompt delivery, one typing attempt, and tool use `none`. The reference image was uploaded through the existing attachment path and its checks (`matchedBy: "name"`); the profile names no file cards in the user turn, so attachment delivery after Send is `not checked`.

The four images of prompts 1 to 3 and the reference request were opened, and each matched its prompt. The reference run kept the subject's likeness. The lighthouse, boat and balloon images matched their prompts too.

## What the runs found

### A hidden tab takes no clicks

Run `36dd18ed` created its Gemini tab hidden (the instance's default), so its Chrome window was minimized and the page read `visibilityState: "hidden"`. The click on the tools button never opened the menu, and the run reported `image_tool_not_found`, which named the wrong cause. With the tab shown (`/show`), the same click opened the menu at once. The adapter now reports a menu that never opened as `image_tool_not_confirmed` (`reason: tools_menu_not_opened`), and the engine records `pageVisibility: "hidden"` in the error of any failure before Send on a hidden page; a mode or image-tool failure's detail then says to show the tab. Instances 3 to 7 were started with `AGENTIFY_DESKTOP_SHOW_TABS=true`. Whether Agentify should show or raise a one-shot tab itself is not decided; `BACKLOG.md` records it.

### A dropped click on "Create image"

Run `f4385403` opened the tools menu and clicked "Create image", and the page did not take the click: afterwards the menu was still open, the item unchecked, the tool off. The same steps run by a script on a fresh chat a minute later, with the engine's timing (items read 250 ms after the tools click, the item clicked 27 ms later), turned the tool on. The cause was not found. Since `00fbfd8` the adapter clicks the unchecked item once more; the four later runs each turned the tool on.

### Download captures take turns

A review of the branch found that Chrome's download folder (`Browser.setDownloadBehavior`) and its `Browser.downloadWillBegin` events are browser-wide, so two captures open at once in two tabs could each take the other's file; a stub-backend test showed one capture returning the other tab's file as its own. It was not seen live. Since `00c628d` captures on the Chrome backend take turns. Run `b33decd9` at `3005272`, with no other capture open, saved its full-size file 1.74 s after the click, as the runs before it did.

A second review found that turns alone leave one way in: a download that begins after its own capture ended (the capture timed out before Chrome reported the download, so it could not cancel it) reaches whichever capture holds the next turn. Since `16c1252` a capture drops a download another of our tabs started, from the frame `Browser.downloadWillBegin` names.

### Which frame starts Gemini's download

Run `6a54cdd6` ran on an earlier form of `16c1252` that dropped only downloads from another tab's main frame. A second CDP client, attached to the Gemini page with only the Page domain on, saw no download event during the run. On the same open tab, with no prompt sent, the saved image's "Download full size image" control was clicked once more and the events were read. Chrome named an out-of-process iframe of the Gemini page as the download's frame (an opaque-origin frame, hence the `blob:null` URL), not the page's target id. `DOM.getFrameOwner` for that frame found its owner element on the Gemini page's session and answered "Frame with the given id was not found" on the ChatGPT tab and on a blank tab. A rule on main frames alone would not have stopped one Gemini tab's late download from reaching another tab's capture.

A throwaway Chrome 158.0.8127.108 on local pages showed the same: a main-frame download names the tab's target id, a same-origin iframe's names its own frame id, a cross-site iframe's names the iframe target's id, and only the owning tab's session finds an owner for either iframe. `16c1252` uses both answers.

Run `0033eee7` ran on the final code (`6133240`) and was watched the same way, with the tab's iframes attached too. At the click Gemini created a new out-of-process iframe under the page, and 5 ms later that iframe reported the download (`blob:null` URL): the download's frame was the iframe, not the page. `DOM.getFrameOwner` for it found an owner element on the Gemini tab and answered "Frame with the given id was not found" on the ChatGPT tab and on a blank tab, so the owner lookup names the Gemini tab, the capture's own. The capture took the download and the run saved it, 1.57 s after the click.

### The mode does not change the image model shown

With "Deeper analysis" (4 Neon) and with "Everyday help" (4 Hydrogen) the answer named "Nano Banana 3" and saved a 2720×1530 file. The Everyday help run was the fastest (35 s against 47 to 65 s); one run each is not enough to say the mode sets the speed. The run left the account's picker on "Everyday help"; it was set back to "Deeper analysis" by hand afterwards.

### Downloads

Nine full-size downloads took 1.4 to 1.9 s from click to file. The engine's limit is 120 s per image because another browser signed in to the same account had downloads slower than 30 s; none was measured here beyond 2 s.

## Not seen live

- `image_not_generated` (text and no image) and `image_download_failed`, including its `capture_busy` reason (another tab's download held Chrome's download folder for the whole limit): no run produced them; they rest on stub-page tests.
- Two tabs downloading at once, and one tab's late download reaching another tab's capture: stub-backend tests only.
- Google's rate-check page: never served. The engine treats `google.com/sorry/` as a blocked page (stub-page test).
- `agentify_download_images` on the Gemini tab returned `image_download_unsupported` through MCP (checked live, nothing sent to Gemini).
