# Changelog

All notable changes to Tapko CDN Widget are documented here.

## [4.11.0.0] - 2026-12-29

### Added
- The feedback mode bar shows the round number, for example "Feedback mode ON · Round 2". It can be turned off in project settings
- Comment pins that overlap are grouped into one marker with a count. Click it to see the list and filter by status

### Changed
- Pins from earlier feedback rounds are hidden

### Fixed
- A short backend hiccup no longer marks a comment as failed before the retry wait is over
- "Retry Now" shows "Retrying…", and dismissing the failed banner leaves an "N not sent" button to bring it back
- Enter and Esc work again in the widget's own fields when the page has keyboard shortcuts
- Typing Japanese, Chinese or Korean with an input method no longer submits or closes the comment early

## [4.10.0.0] - 2026-12-28

### Added
- A few seconds into a slow screenshot, a "Send without screenshot" link (and Esc) lets the person send the comment without waiting
- A short notice when a comment is sent without a screenshot because the capture failed

### Fixed
- A half-written comment is no longer lost to a stray tap elsewhere on the page. Esc on a card with a draft asks for a second press before discarding

## [4.9.0.0] - 2026-12-18

### Added
- A "Powered by tapko" link on Free-plan widgets. Paid plans don't show it
- Recording length follows the plan: the widget uses the backend's `maxRecordingSeconds` as the cap, and hides the Record button when it is 0 (Free)
- A comment that could not be sent shows as "Not sent" on its pin. It stays after a reload, shows the failed banner again, and goes back to normal on retry

### Fixed
- Pins are no longer drawn for resolved or closed feedback
- Submitting a comment by clicking an SVG element no longer throws a DataCloneError
- Screenshots taken in the browser keep CSS-in-JS styles, the hidden state of fixed elements and the page background

## [4.8.0.0] - 2026-12-09

### Added
- Screen recording: a Record button in the comment card records the current tab, optionally with the mic, for up to 60 s with a countdown. A recording-only comment can be submitted. The button is hidden in browsers that can't record (for example iOS)
- Each submit now sends a small `usage` object (`hasAnnotation`, `hasRecording`, `hasScreenshot`) so the backend can record a GA4 usage event. It is not stored on the feedback

### Changed
- The comment card closes the moment you press Submit, and the pin shows a saving ring while the screenshot and upload finish
- Draw and Record screen are now two equal labelled buttons under the text box (Draw has a scribble icon), and the mic is on by default with no separate toggle
- While recording, the comment card collapses to a small pill at the top right with a timer and a Stop button, so the page stays visible. It keeps recording across client-side page changes
- While recording, the page is usable: clicks, forms and checkboxes go to the page instead of starting a new comment (which used to cancel the recording). Esc stops the recording and keeps it
- Leaving the page while recording (for example a button that navigates) pauses the recording. Coming back with Back shows a "Recording paused" banner at the bottom centre of the screen with Resume, Restart and Stop. Resume continues into the same video with a fresh screen share; Restart starts over; Stop keeps what was captured. Time away is not recorded and does not count toward the 60 s limit
- Once a recording is attached, the Draw button hides and a prominent "Recording attached" box with the duration and a remove button takes its place
- Clicking the attached recording plays it in a centred preview over a dimmed page, half the screen wide and tall, with a close button. Esc, the backdrop and the close button all close it

### Fixed
- Recording preview: recordings now get their real length written into the file when you stop (the browser leaves it out), so the preview no longer has to jump to the end and back to find the length, which could interfere with first-play audio. Playback starts after that, not during it. The saved video also shows its length everywhere
- Pages whose 3D or WebGL scene only redraws on scroll (react-three-fiber on-demand rendering) no longer submit a blank canvas in screenshots
- Screenshots keep their styling on heavy pages. Stylesheets are inlined first with their own time budget, so images and fonts can no longer use it up and leave the page unstyled
- One flat-colour server render (for example a preloader still on screen) no longer switches every later comment on that page to in-page capture. It takes two in a row
- Screenshots of the page as it was at Submit: the snapshot is taken at the moment you press Submit, so scrolling right after no longer captures the wrong section
- Autoplay hero videos show their current frame in screenshots instead of a grey gradient, and site web fonts are kept in screenshots

## [4.7.3.0] - 2026-12-07

### Fixed
- WebGL scenes that only redraw on scroll no longer come out blank in screenshots
- Screenshots captured from the browser keep the page's styling on heavy pages: stylesheets are now inlined first, with their own time budget, so images and fonts can't crowd them out
- One flat-colour server render (a preloader or mid-animation frame) no longer switches every later comment on that page to in-browser capture. It takes two

## [4.7.2.0] - 2026-11-26

### Changed
- Sending a comment no longer waits for the screenshot. Capture starts while you type; if it isn't ready within 1.5 s the card closes and the screenshot finishes in the background, even across a page reload
- Queued comments upload their screenshot, logs and network logs in parallel, and comments queued while others are sending go out right after instead of on the next 5 s poll

### Fixed
- Pages with WebGL or canvas heroes no longer submit with a black or missing screenshot. Transparent canvases keep their transparency, and a page whose server render comes back as one flat colour falls back to the in-page capture
- Sticky headers stay where they were on screen in screenshots
- CSS inside `<style>` tags is no longer escaped in screenshots, which had blacked out some heroes
- Heavy pages capture within a time budget instead of stalling: asset inlining stops after 5 s and a renderer call gives up after 12 s

## [4.7.1.0] - 2026-11-13

### Fixed
- Feedback text with `&`, `<` or quotes no longer shows up as `&amp;` and similar in the tapko.app dashboard and in ClickUp. The widget now stores the text exactly as typed and escapes it only when displaying it
- The GitHub Pages deploy installs build tools correctly again
- Comments sent from Safari and DuckDuckGo are no longer lost. Queued screenshots and logs are saved in a form WebKit can upload, and if an upload still fails, the comment is submitted anyway with whatever did upload
- Screenshots of login-protected pages (session cookie or staging password) include the site's own images and styles, such as the logo, instead of showing them broken

## [4.7.0.0] - 2026-10-08

### Added
- Pin detail cards show a "Needs Clarification" badge

### Fixed
- A status the widget doesn't recognize is shown as plain text instead of being inserted into the page as HTML
- Status badges stay on one line on narrow pin cards

## [4.6.0.0] - 2026-10-05

### Added
- `alwaysOn` and `anchorEl` widget modes so Tapko's own canvas page can host the widget: the widget enters feedback mode on load, skips the entry button, and anchors pins to the canvas image instead of the page

### Fixed
- Comment text boxes are readable again on dark OS/browser themes

## [4.5.0.0] - 2026-09-24

### Added
- New visitors are guided into feedback mode from a link (e.g. from an install-confirmation email) — pointed at the entry button and told to click the page once they're in, for a smoother first comment
- Local screenshot mode now falls back to DOM capture when a direct capture attempt fails or the display is HiDPI, instead of submitting with no screenshot at all
- Inline error shown when Draw mode has no screenshot available to draw on

### Fixed
- Root-caused and documented the "widget only installs on one page" report — four distinct defects, tracked in `docs/WIDGET_INSTALL_SCOPE.md`

## [4.4.0.0] - 2026-07-23

### Added
- Widget now renders your own custom placeholder and submit-button text, matching whatever you set in Project Settings
- Widget position is now configurable per project — the feedback entry button, "view all" button, and related indicators respect your chosen corner (bottom-right, bottom-left, top-right, top-left)
- Screenshot capture now works correctly on pages behind a login wall or redirect — when a project is flagged as auth-walled, the widget captures the visitor's authenticated page directly instead of attempting a blind anonymous navigation

### Fixed
- Fixed an XSS vulnerability where a visitor's in-progress comment text could be interpolated unsafely into the widget's HTML
- Self-hosted installs no longer send analytics data to Tapko by default — a hardcoded analytics ID was removed and analytics is now opt-in only
- Removed a secret key value that was being included in error logs
- Removed a committed session-cookie file from the repo history going forward

## [4.3.0.0] - 2026-05-14

### Added
- URL-based screenshot as primary render path — when a renderer URL is configured, the widget now sends `{url, width, height, devicePixelRatio, scrollX, scrollY}` to the renderer's `/render` endpoint so Puppeteer navigates the live page directly, producing higher-fidelity captures with no serialization overhead

### Fixed
- DOM screenshot white-screen: animation and transition states are now frozen in the serialised HTML clone before it is sent to the renderer (`animation-play-state:paused`, `transition-duration:0s`), preventing mid-animation frames from producing blank captures
- DOM screenshot missing CSS custom properties: computed `--*` variables are snapshotted from the live `:root` before the DOM clone is built and re-injected as a `:root{...}` block in the clone, so design-token-driven colours and spacing now appear correctly in the renderer
- All local-testing example pages now reference the widget script via a relative path (`/dist/tapko-widget.js`) instead of hardcoded `localhost` ports, so the test suite works from any dev server regardless of port

### Changed
- Screenshot capture waterfall: URL-based path is attempted first, DOM serialisation second, `getDisplayMedia` third — each fallback is only reached if the previous path fails or is unconfigured

## [4.2.0.0] - 2026-05-13

### Added
- Edit feedback — widget users can edit the title of their own pins inline; changes are saved to the backend with ownership verification
- Delete feedback — widget users can delete their own pins with an in-card confirmation step before the request fires
- "Edited" badge on pin detail cards for modified feedback
- `deleteFeedback` and `updateFeedback` API client methods with explicit `userId` for backend ownership checks
- Redirect detection in `APIClient._request` — logs a clear error when a 3xx is received instead of silently failing on CORS pre-flight

### Changed
- `DELETE` API requests can now carry a JSON body (needed to send `userId` for user-initiated deletes)
- `isOwner` flag from backend response gates Edit/Delete button visibility on pin detail cards
- `editedAt` stored as Unix ms (matching backend/DynamoDB contract) rather than ISO string

### Fixed
- Annotation coordinates now scale correctly from drawing-canvas space to screenshot image space — fixes misaligned annotations on screenshots captured at different resolutions (e.g. Screen Capture API resolution caps)
- `outsideClickHandler` is now removed when `showPinDetail` replaces an already-open card, preventing the new card from closing on the next document click
- `err.message` in save-failure error UI now escaped via `_escapeHTML` to prevent HTML injection from server error text
- `updateFeedback` now throws immediately if `userId` is undefined rather than silently dropping the field from the request body
- Delete operation now removes IndexedDB pin record before removing the card DOM element, so a storage failure restores the card with an error state instead of leaving an orphaned pin dot
