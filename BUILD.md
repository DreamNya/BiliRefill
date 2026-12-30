# Reproducing the BiliRefill Firefox package

Extract the source ZIP into an empty directory. Run the following commands at its root. The tested toolchain is Node.js 26.13.1 and npm 11.20.0 on Windows x64. Dependencies come from the public npm registry and are pinned in package-lock.json.

```sh
npm ci
npm run package:firefox
```

Compare the resulting `dist/release/BiliRefill-<version>-firefox.zip` with the submitted extension. The uncompressed extension is in `dist/release/firefox/`. The second ZIP ending in `-firefox-source.zip` contains the build sources. No signing key, account, global build tool or environment variable is needed.

The entry points are in `scripts/build.mjs`. esbuild bundles TypeScript, CSS, SVG and WebP from the provided files. The Firefox target selects `config/firefox/manifest.json` and enables `__FIREFOX__` for the permission checks. The two public keys in config are validated by the shared build script and are not inserted into the Firefox package. fflate produces the ZIP with sorted paths and a fixed timestamp. Only the Firefox build is required for review.
