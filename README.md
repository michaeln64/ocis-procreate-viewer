# Procreate Viewer for ownCloud Infinite Scale

An oCIS web app that opens `.procreate` files right in the oCIS file browser.
It works in any browser and on phones, and nothing is installed on the server
apart from two static files.

- Rebuilds the full-resolution flattened image from the file's composite layer
- Supports older (LZO `.chunk`) and current (Apple LZ4 `.lz4`) Procreate files
- Respects canvas rotation, flips and background colour (shows a checkerboard when the background is hidden)
- Zoom (wheel, trackpad pinch, touch pinch, buttons), pan by dragging, double-click to toggle fit and 100%
- Download the flattened image as a PNG, or the original .procreate file
- Thumbnails for `.procreate` files in the file list (list and tiles view)
- Thumbnails load only for files on or near the screen, and are saved in the browser at a small size (384 px, about 15 KB each, at most 600 kept), so a folder you have opened before shows them without downloading anything
- At most 150 thumbnails are held in memory; ones scrolled out of view are dropped and reloaded from the saved copy, so big folders stay light on older devices
- Downloads only the parts of the file it needs: the image data, not the other layers or the timelapse video. In tests this cut a 116 MB file to about 22 MB, and a thumbnail costs about 0.6 MB.
- Shows the embedded preview straight away and paints the full-resolution tiles over it as they arrive, so large files are usable while they load
- Rotated or flipped canvases are shown with a transform instead of copying the whole image, which keeps memory low on big canvases
- Falls back to the file's embedded thumbnail if a future format can't be decoded

Decoding approach is ported from Jarom Vogel's
[ProcreateViewer](https://github.com/jaromvogel/ProcreateViewer) (MIT).

## Install

1. Copy the folder `procreate-viewer/` (`manifest.json` and `procreate-viewer-<hash>.js`,
   from the release zip or from `dist/` after building) into the oCIS web apps directory:

   | Setup | Path |
   |---|---|
   | Default | `$OCIS_BASE_DATA_PATH/web/assets/apps/` (usually `/var/lib/ocis/web/assets/apps/`) |
   | Custom | whatever `WEB_ASSET_APPS_PATH` points to |

   You should end up with:

   ```
   .../web/assets/apps/procreate-viewer/manifest.json
   .../web/assets/apps/procreate-viewer/procreate-viewer-<hash>.js
   ```

   With Docker, copy into the volume mounted at `/var/lib/ocis`, e.g.
   `docker cp procreate-viewer <ocis-container>:/var/lib/ocis/web/assets/apps/`.

2. Restart oCIS.

To update, delete the old files in that folder, copy in the new ones and restart oCIS.
The bundle's filename changes with every build, because oCIS tells browsers to cache
app files for 7 days and a fixed name would leave people running the old version.

3. Click a `.procreate` file in Files. It opens in the viewer. You can also use
   the file's context menu and choose "Open in Procreate Viewer".

## Develop

Requires Node 20+ and pnpm.

```bash
pnpm install
pnpm build          # -> dist/
pnpm check:types
```

Decoder tests run against real files:

```bash
PROCREATE_SAMPLES=/path/to/folder/of/procreate/files pnpm test
```

Each file is decoded and compared with the thumbnail Procreate embeds in it.
The rest of the tests run without sample files, including checks that
damaged or hostile files fail quickly instead of hanging the page.

Standalone harness (no oCIS needed): put `.procreate` files in
`dev/public/samples/`, then run `pnpm vite --config dev/vite.config.ts` and open
`http://localhost:9731/?file=<name>.procreate`.

## Limits

- Shows the flattened image only, not individual layers.
- Very large canvases are shown at reduced resolution on devices with little memory: iPhone/iPad (iOS limits canvases to about 16.7 MP), and in Chrome or Edge on devices with 4 GB or less.
- The flattened image is held in browser memory (4 bytes per pixel), so very large canvases can be slow on a phone.
- Thumbnails are made in the browser from the preview Procreate saves inside each file. Other oCIS clients, like the desktop and mobile apps, still show a plain icon.
- Saved thumbnails are kept per user in the browser's storage for the oCIS site. They are deleted when you sign out or when someone else signs in on that browser, and nothing is saved for visitors using a public link. If the browser is closed without signing out, they stay until the next sign-in or until the site data is cleared.
