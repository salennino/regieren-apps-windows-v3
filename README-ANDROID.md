# Regieren — Android build (offline/local storage)

This project was converted from the original server-backed app (Next.js API
routes + Postgres) into a **fully client-side** app that:

- stores sessions, messages, and settings in **IndexedDB** inside the
  Android WebView (no database, no server to run) — see `src/lib/idb.ts`,
  `src/lib/local-db.ts`, `src/lib/local-router.ts`
- is built with `next build` using **static export** (`output: "export"`
  in `next.config.ts`), producing a plain `out/` folder of HTML/JS/CSS
- is wrapped into an Android app with **Capacitor**
  (`capacitor.config.ts`, `webDir: "out"`)
- is compiled into a debug `.apk` automatically by
  `.github/workflows/android-build.yml` on every push to `main`, or
  manually via the "Run workflow" button (Actions tab)

## 1. Push this to a GitHub repo

```bash
git init
git add .
git commit -m "Regieren Android build"
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

## 2. Add the two required repo secrets

**Settings → Secrets and variables → Actions → New repository secret**

| Secret name | Value |
|---|---|
| `NEXT_PUBLIC_LLM_BASE_URL` | A URL your **phone** can reach (not `127.0.0.1`) — your gateway's LAN IP, a public tunnel/domain, or a hosted instance |
| `NEXT_PUBLIC_LLM_API_KEY` | Your unified LLM key |

Both get **baked into the APK at build time** — read the warning below.

## 3. Run the build

Push to `main`, or open the **Actions** tab → "Build Android APK" →
**Run workflow**. When it finishes, download the `regieren-debug-apk`
artifact from the run page and install it on your phone
(enable "Install unknown apps" for your file manager/browser).

## ⚠️ Things that changed, and why they matter

1. **The LLM key ships inside the app.** Per your choice, the key is
   embedded in the JS bundle instead of staying on a private server. Anyone
   who gets the `.apk` file can extract `NEXT_PUBLIC_LLM_API_KEY` from it
   (unzip the APK, grep the JS). Treat this build as "only as secret as
   handing someone the key directly." Rotate the key if the APK ever leaks.
2. **`NEXT_PUBLIC_LLM_BASE_URL` must be reachable from the phone**, not
   `127.0.0.1` (that only means "this device" — on a phone, that's the
   phone itself, not your computer running the gateway). Use your
   computer's LAN IP (`http://192.168.x.x:31415`) if testing on the same
   Wi-Fi, or a properly hosted/tunneled URL for general use.
3. **CORS.** The gateway now gets called directly from the WebView instead
   of from a Node server. If it doesn't send
   `Access-Control-Allow-Origin` headers, chat/image/model requests will
   fail with a CORS error in the app even though the URL is reachable.
   If you control the gateway, enable permissive CORS on it; otherwise
   you'll need a small reverse proxy in front of it that adds those headers.
4. **Changing the key/URL means rebuilding the app**, since they're
   compiled in, not read from a `.env` at runtime on the phone.
5. Postgres/Drizzle (`src/db/*`, the old `/api/*` route handlers, and
   `.env` `DATABASE_URL`) were removed entirely — they can't run inside a
   static-exported WebView app. All of that logic now lives in
   `src/lib/local-db.ts` + `src/lib/local-router.ts`, using IndexedDB.

## Local testing without Android

```bash
npm install
NEXT_PUBLIC_LLM_BASE_URL=http://127.0.0.1:31415 NEXT_PUBLIC_LLM_API_KEY=your_key npm run build
npx serve out
```

## Building the APK yourself (instead of CI)

Requires Android Studio / Android SDK + a JDK installed locally.

```bash
npm install
NEXT_PUBLIC_LLM_BASE_URL=... NEXT_PUBLIC_LLM_API_KEY=... npm run build
npx cap add android      # first time only
npx cap sync android
cd android && ./gradlew assembleDebug
# APK at android/app/build/outputs/apk/debug/app-debug.apk
```
