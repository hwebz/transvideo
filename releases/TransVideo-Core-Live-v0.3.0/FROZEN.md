# Frozen release: TransVideo Core Live v0.3.0

Snapshot of the version the user accepted as working, made on 2026-12-23 (Asia/Saigon).

- The unpacked extension is in dist/extension. Its manifest version is 0.3.0.
- The snapshot contains the portable core, browser extension source, Node adapters, media bridge, build scripts, package lock, tests, compiled artifacts and configuration example.
- The last completed core verification passed 26 tests, core typechecking and extension build. The selected evaluation outputs are included for reference.
- The local .env, API credentials, node_modules, browser profile, transient cache and downloaded source video are excluded.
- To restore, extract/copy into a separate working directory, install dependencies with npm ci if source builds are needed, and provide your own .env. Use the packaged dist/extension to load the frozen build in Developer Mode.
- The local media bridge requires yt-dlp/FFmpeg, and the local 9router service and its credentials are maintained separately.
- SHA256SUMS.txt lists the SHA-256 of every snapshot file except itself. The accompanying .zip.sha256 verifies the archive. The documentation has been anonymized and both integrity manifests regenerated. Packaged code and evaluation artifacts retain their original bytes. Work on future versions in the project working directory or a new copy.

