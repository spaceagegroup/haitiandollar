# Haitian Dollar (HTD)

Digital settlement infrastructure for Haiti built around the fixed 1912 convention: **1 HTD = 5.00 HTG**.

## Repository Structure

| Path | Description | Commands |
|---|---|---|
| `lib/`, `test/` | Flutter consumer wallet & merchant POS terminal (Kreyòl, Français, English; Sun/Night modes; PIN + duress mode; QR invoicing; live BRH rates) | `flutter pub get`, `flutter analyze`, `flutter test` |
| `scripts/` | Daily Banque de la République d'Haïti (BRH) rate scraper, quote status helper, and X (Twitter) publisher | `npm test`, `npm run fetch-rates`, `npm run post-to-x` |
| `server/` | Node.js / Express MonCash merchant settlement & reserve bridge service | `cd server && npm test`, `npm start` |
| `*.html`, `firebase.json` | Production static website deployed to Firebase Hosting (`haitiandollar.com`) | Deployed via `.github/workflows/firebase-hosting-merge.yml` |
| `htd-website/` | Next.js 16 (App Router + Tailwind CSS) web application | `cd htd-website && npm run lint && npm run build` |
| `.github/workflows/` | Automated BRH daily rate sync (`fetch-rates.yml`) and Firebase Hosting CD | — |

## Quick Start

### Flutter Wallet App

```bash
flutter pub get
flutter analyze
flutter test
flutter run
```

### BRH Daily Rate Pipeline

```bash
npm ci
npm test
npm run fetch-rates
```

- Parses `https://www.brh.ht/taux-du-jour/` including the BRH publication (value) date, reference rate, commercial banking and informal market spreads, TMA/AAR, and daily variations.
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

### Next.js Website (`htd-website/`)

```bash
cd htd-website
npm install
npm run lint
npm run build
```

## Legal Notice

HTD is a digital settlement unit fixed to 5 HTG by protocol convention. Haitian Dollar Inc. (SEC CIK 0001906040) is not affiliated with or endorsed by the Banque de la République d'Haïti (BRH).
