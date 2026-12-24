# ADR 0019: Generate Gemini Images on the One-Shot Engine

- **Status:** Accepted
- **Date:** 2026-12-09
- **Amended:** 2026-12-17 (ADR 0020 — the one-shot engine is gone: an image request runs on `ProviderCore`, and a site takes one when its adapter has `capabilities.imageGen`)
- **Deciders:** the maintainer, who asked for Gemini image generation through Agentify on 2026-12-09, and the 2026-12-09 build session
- **Amends:** ADR 0017 — the engine no longer refuses every image request; a site whose adapter can turn its image tool on runs one
- **References:** `enableTool`, `confirmToolStillOn`, `downloadImages` and `geminiImageModelFromTurnText` in `providers/gemini/images.mjs`; `pollTurnState` in `providers/gemini/adapter.mjs`; `imagePixelSize` in `provider-core.mjs`; `providerImageArgs` and `finalizeQueryOutputs` in `http/run-outputs.mjs`; `agentify_image_gen` in `mcp-tools.mjs`; `DownloadTurns`, `#downloadEventsNotFromOtherTabs` and `downloadTab` in `chrome-cdp-backend.mjs`; ADR 0007 (completion evidence), ADR 0004 (query attachments for image generation); probe record `docs/probes/2026-12-09-gemini-image-generation.md`

## Context

Gemini's image model was wanted through Agentify on a Google AI Ultra account. Agentify already drove gemini.google.com for text through the one-shot engine (ADR 0017), but the engine refused every image request with `image_generation_unsupported`, and `agentify_image_gen` saved images only from ChatGPT.

The signed-in Ultra page, read live on 2026-12-09:

- The image tool is a checkbox item, "Create image", in the composer's "Upload & tools" menu. Once on, the composer shows an "Images" chip (its close control was labelled "Deselect Images" in Agentify's Chrome and "close Images" in another browser signed in to the same account) and the placeholder "Describe your image". Both stay while text is typed.
- While it draws, the answer shows the line "Creating your image with Nano Banana 3", then a few progress headlines. That line is the only place the page named the image model.
- The answer holds each image as `single-image > img.image` with a "Download full size image" control. That control is in the page, and the stop control still shows, before the image has loaded (`src` empty, natural size 0×0). When the answer is done the stop control is gone, the image has loaded, and the answer bar (`message-actions`) shows. The answer's text is only control labels ("Edit").
- The full-size download is a `blob:` download named `Gemini_Generated_Image_<id>.jpeg`. Here it arrived 1.5 s after the click (2720×1530, 3.9 MB); in another browser signed in to the same account the same control sometimes took longer than 30 s, and a script that waited 30 s missed 4 of 7. The on-page image was 2720×1530 here, the same as the file, and 1344×756 against a 2688×1512 file in that other browser, so the page's image size does not say the file's.
- An attached image shows as a thumbnail chip with no text; its file name is only in the chip's tooltip (`aria-describedby`).
- Google answers rapid loads with its rate check, `https://www.google.com/sorry/index?continue=…`.

## Decision

An image request (`imageGeneration`) runs on the one-shot engine when the site's adapter has `enableImageTool` and `readImageTool`; Gemini's does, Kimi's does not, so Kimi still refuses with `image_generation_unsupported`. ChatGPT keeps its own controller and image path unchanged.

The engine runs the text query's steps with these additions:

- **Tool on, and confirmed:** after the mode and before any file or text, the adapter turns the tool on. Gemini's opens "Upload & tools" and clicks "Create image" unless it is checked, since it toggles; a click the page drops leaves the item unchecked, so it is clicked once more (one live run lost a click, cause not found). On means both marks show: the placeholder and the chip. The engine reads the tool again after the files are uploaded, before typing, and again just before Send. A menu without the item fails as `image_tool_not_found`; a menu that never opens, or a tool the page does not show as on, fails as `image_tool_not_confirmed`, with `failureStage` `enable`, `before_typing` or `before_send`. Nothing is sent in either case. Any failure before Send on a page that reads `visibilityState: "hidden"` records `pageVisibility: "hidden"`: a minimized Chrome window takes no clicks, and a hidden tab's run first failed that way. *(Amended 2026-12-24: the run now reports a hidden tab, in its detail, only when Gemini's mode button is missing or its mode, Thinking level or tools menu did not open.)*
- **Completion:** the new-turn rule of ADR 0017 stays (an assistant turn newer than the pre-send count). The run completes when that turn has at least one generated image, every one of them loaded with its full-size control present, no stop control showing, the turn's answer bar showing, all of it unchanged for the stable window. Its evidence source is `image-output` (ADR 0007). The full-size control alone, or a missing stop control alone, is not enough: both appear before the image has loaded.
- **Text and no image:** a finished new turn with answer text and no image (a refusal, or a question back) fails as `image_not_generated`. The run record keeps the text in `imageDebug.answerText`.
- **Full-size bytes:** each image is saved by clicking its own "Download full size image" control under the browser backend's download capture, into the run's artifacts folder, up to `maxImages`. When the control has no size, the image is hovered and the control read again, in case it takes size only on hover. A download that does not complete within 120 s of its click fails the run as `image_download_failed` (`reason: timeout`). The limit is four times the 30 s that missed most downloads in another browser signed in to the same account; the nine downloads in the probes took 1.4 to 1.9 s. On the Chrome backend the download folder (`Browser.setDownloadBehavior`) and the download events are browser-wide, so the captures of one browser take turns: a capture waits for another tab's open capture at most its own 120 s, and its own limit starts with its turn, so a wait does not shorten its download's time. A folder held for the whole limit fails the run as `image_download_failed` (`reason: capture_busy`) before any click. Turns alone do not cover a download that begins after its own capture ended (a capture that times out before Chrome reports its download cannot cancel it), so a capture also drops a download another of our tabs started, known from the frame `Browser.downloadWillBegin` names: another tab's main frame, whose id is that tab's target id, or a frame inside another open tab's page, which only that page's session finds an owner element for (`DOM.getFrameOwner`). Gemini's full-size download starts in an out-of-process iframe of its page (Chrome 158.0.8127.108). A download no open tab of ours owns still passes. The Electron backend needs no turns: each of its captures takes only its own window's downloads and sets each file's path.
- **Pixel size from the file:** each saved file's width and height are read from its own header (JPEG, PNG or WebP). A saved file that is not an image fails as `image_download_failed` (`reason: not_an_image`).
- **The image model:** the line "Creating your image with …" is read on every poll of the new turn and recorded as `answerSettings.imageModel` with `imageModelSource: "answer-progress-label"`; when the page never shows it, `imageModelUnreadReason: "not_shown"`. The picker's model and mode are recorded as for text.
- **Rate check:** an adapter may name URLs that are always a challenge (`blockedUrls`). Gemini names Google's `/sorry/` page, so a tab sent there is blocked as `captcha` and put in needs-attention whatever language the page is in. Page text about unusual traffic was already a challenge.
- **Attachment chips without text:** a chip that shows no text is named by its tooltip (`aria-describedby`), so a reference image goes through the attachment checks that text files use.

The HTTP layer passes the run's artifacts folder and `maxImages` to the engine for a one-shot image request. It registers each saved image as an artifact (`role: generated_image`) and lists the images, with path, name, type, bytes, SHA-256, width, height and download time, in `outputManifest.images` and `metadata.json`. An `image-output` result with no saved image is an error, `image_output_missing`, never a success. `assistant_response.md` lists the saved images as Markdown images, so the completion receipt hashes a file that names them.

`agentify_image_gen` with `model: "gemini"` returns the images the run saved and calls no latest-image download afterwards. `/download-images`, and `/artifacts/save` with `mode` "images" or "all", refuse a one-shot vendor with `image_download_unsupported` instead of returning an empty list, before any tab is opened for it.

## Rationale

The page's own download was chosen over fetching the full-size URL inside the page. The full-size URL appears only after the control is clicked (the page fetched `gg-dl` and `rd-gg-dl` URLs on googleusercontent hosts), so fetching it would mean imitating that request; the control is what a person uses, and the backend's download capture already serves ChatGPT's file downloads.

Reading the tool's state from the composer (placeholder and chip) rather than from the menu's checked item avoids opening the menu again at each check: an open menu covers the composer, and every extra open is page interaction. The menu's checked state was confirmed live to agree with the two marks.

## Consequences

Positive:

- A Gemini image request ends either with saved full-size files whose pixel sizes come from the files, or with a named failure that saved nothing as output: tool missing, tool off, text instead of an image, download not in time.
- A reference image is uploaded and checked like any other attachment.

Negative:

- The tool, chip, placeholder, image and download selectors are read from one account's page on one day (`source: live-page`); a Gemini redesign breaks the path closed, with a named failure, not open.
- The model label is a progress line that disappears; an answer that skips it records the model as unread.
- The 120 s download limit rests on nine downloads under 2 s here and downloads slower than 30 s in another browser signed in to the same account; no download was timed beyond 30 s.
- With the Chrome backend the Gemini tab must be shown; a hidden tab's run fails before Send. Agentify does not show or raise the tab itself (`BACKLOG.md`).
- "Deeper analysis" and "Everyday help" both drew with the model the page named "Nano Banana 3"; "Code & complex work" was not tried.
- On the Chrome backend one tab's slow download delays another tab's, up to the limit. ChatGPT's artifact save does not close its capture when a step before the file throws, so that capture keeps the turn until its own limit; and a ChatGPT report download, whose caller clicks without waiting for its capture to be set up, can begin during another tab's turn when it has to wait: that capture drops it when the report's frame is found in the ChatGPT tab, but the file lands in that capture's folder and the report capture, listening only from its own turn, returns nothing (`BACKLOG.md`). A download whose frame no open tab of ours owns still reaches the open capture: a page Agentify did not open, an iframe of a tab closed since, or, not checked, a frame nested inside another iframe.

## Revisit Triggers

- A Gemini page change that makes any of the named failures fire on a working account.
- A download observed live to take longer than 60 s, which would bring the limit within a factor of two.
- A site other than Gemini gaining an image adapter.
