# Haitian Dollar (HTD)

Digital settlement infrastructure for Haiti built around the fixed 1912 convention: **1 HTD = 5.00 HTG**.

## Repository Structure

| Path | Description | Commands |
|---|---|---|
| `lib/`, `test/` | Flutter consumer wallet & merchant POS terminal (Kreyòl, Français, English; Sun/Night modes; PIN + duress mode; QR invoicing; live BRH rates; MonCash gateway) | `flutter pub get`, `flutter analyze`, `flutter test` |
| `scripts/` | Daily Banque de la République d'Haïti (BRH) rate scraper, quote status helper, and X (Twitter) publisher | `npm test`, `npm run fetch-rates`, `npm run post-to-x` |
| `server/` | Node.js / Express MonCash merchant settlement & reserve bridge service | `cd server && npm test`, `npm start` |
| `*.html`, `src/`, `styles.css`, `firebase.json` | Production static website with prebuilt Tailwind CSS deployed to Firebase Hosting (`haitiandollar.com`) | `npm run build:css` (deployed via `.github/workflows/firebase-hosting-merge.yml`) |
| `.github/workflows/` | Automated BRH daily rate sync (`fetch-rates.yml`), CI checks (`ci.yml`), and Firebase Hosting CD | — |

## Quick Start

### Flutter Wallet App

```bash
flutter pub get
flutter analyze
flutter test
flutter run
```

To point the wallet at a live or local MonCash settlement server, pass compile-time defines:

```bash
flutter run --dart-define=SETTLEMENT_API_URL=http://10.0.2.2:4000 --dart-define=SETTLEMENT_API_KEY=<key>
```

For Android release signing, create `android/key.properties` (git-ignored) with `storeFile`, `storePassword`, `keyAlias`, and `keyPassword`. Without it, `release` falls back to the debug keystore for local builds.

### Static Website & BRH Daily Rate Pipeline

```bash
npm ci
npm test
npm run build:css
npm run fetch-rates
```

- Parses `https://www.brh.ht/taux-du-jour/` including the BRH publication (value) date, reference rate, commercial banking and informal market spreads, TMA/AAR, daily variations, and banking FX volume.
- Refuses to overwrite `htd-quote.json` if BRH is unreachable or the reference rate fails plausibility bounds (`50–2000 HTG/USD`).
- Deduplicates `htd-quote-history.json` and X posts by BRH publication date so weekend/holiday bulletins are not double-counted or re-tweeted.

### MonCash Settlement Server

```bash
cd server
cp .env.example .env
npm install
npm test
npm start
```

Configure `SETTLEMENT_API_KEY` and `MONCASH_WEBHOOK_SECRET` in `.env` for authenticated settlement requests and verified MonCash IPN webhooks. When MonCash credentials are unset, the server runs in sandbox simulation mode.

## Legal Notice

HTD is a digital settlement unit fixed to 5 HTG by protocol convention. Haitian Dollar Inc. (SEC CIK 0001906040) is not affiliated with or endorsed by the Banque de la République d'Haïti (BRH).
