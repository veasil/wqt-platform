# Synthetic preview fixtures

No customer files or real download-center documents are committed here.

- `sample.png`: small valid PNG for browser decode checks.
- `two-page.pdf`: ReportLab-generated two-page text document for canvas pixels, navigation and zoom.
- `sample.mp4`: two-second moving test pattern, generated with `ffmpeg -f lavfi -i testsrc2=size=64x64:rate=24 -t 2 -an -c:v libx264 -pix_fmt yuv420p -movflags +faststart sample.mp4`. Multiple frames are required to prove playback advances; a one-frame video cannot provide that evidence reliably.
- `renamed-html.png`: deliberate HTML payload with an image extension for signature rejection.

Browser tests use the real application's CSP, synthetic Bearer credentials and intercepted file responses. No database or external storage is required.
