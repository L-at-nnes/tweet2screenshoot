# Tweet2Screenshot

A userscript that adds **Download post** to the share menu on X (Twitter). One click saves the post in the most useful form:

| Post contains | You get |
|---|---|
| Text, quotes, link cards, photos with text | A PNG screenshot of the real post |
| Only images | The original image files, untouched |
| A video | An MP4 of the post with the video playing inside it |

The screenshot is the post as X renders it (same fonts, avatar, quote and stats bar), at a phone-like width. Photo carousels are expanded into a grid so every photo is visible.

## Install

1. Install a userscript manager: [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/).
2. Open the [raw script](https://raw.githubusercontent.com/L-at-nnes/tweet2screenshot/main/tweet2screenshot.user.js) and confirm the install. Updates are picked up automatically.
3. Reload x.com.

## Usage

Click the share icon under any post and pick **Download post**. Nothing pops up: the tab title shows a marker (⏺) while the file is being prepared, and the download starts when it is ready.

Tested on post pages and on the saved posts page.

## Details

- **Video** is decoded and re-encoded with WebCodecs, so it runs much faster than playback (a 2 minute video takes about 15 seconds). The audio track is copied as is. If WebCodecs is unavailable it falls back to recording in real time, and then to a PNG.
- **Video quality** uses the best rendition up to 1280 px wide. The player is roughly 900 px wide in the capture, so a larger source would only slow things down.
- **Metadata**: the link to the post is stored in each file (PNG `Source` and `Comment` text chunks, JPEG comment, MP4 comment tag).
- **File names** look like `tweet-<handle>-<id>.png`, with `-1`, `-2`... added for multi-image posts.
- **Errors** show a short toast at the bottom of the page and are logged to the console with the `[Tweet2Screenshot]` prefix.

## How it works

- Screenshots use [html-to-image](https://github.com/bubkoo/html-to-image) on the live post element.
- Video files come from X's syndication endpoint, with the fxtwitter and vxtwitter APIs as fallbacks. No account or API key is needed.
- Demuxing and muxing use [mp4box.js](https://github.com/gpac/mp4box.js) and [mp4-muxer](https://github.com/Vanilagy/mp4-muxer).
- Requests that X's CSP or CORS policy blocks go through the userscript manager (`GM_xmlhttpRequest`).

## Requirements

- A Chromium-based browser (Chrome, Edge, Brave) recent enough to support WebCodecs for the fast video path. Other browsers fall back to the slower recording path.
- The page must stay visible while a video or screenshot is being rendered, because browsers pause rendering in background tabs.

## Limitations

- Video posts need a public MP4 source. If none is found, you get a screenshot instead.
- X changes its markup from time to time. If the menu entry or the layout breaks, the selectors at the top of the script (`data-testid` values) are the place to look.
