# Barn-Banken

A playful, offline-first Progressive Web App (PWA) built as a digital piggy bank for young children in a cashless world. No frameworks, no external CDNs, no tracking, and zero hardcoded personal data.

**Live App (PWA):** https://pholx.github.io/Barn-Banken/

> Note: The app interface is in **Swedish** because it is designed for young Swedish-speaking children.

## Features

- **Two buckets:** **Spendera** (immediate spending) and **Spara** (long-term savings).
- **Interactive coin sorter:** Drag `10 kr` coins (or tap buttons) into Spendera and Spara during allowance day, chores, or gifts.
- **Scheduled weekly allowance:** Parents pick the exact weekday and time under the PIN-protected menu; the allowance waits automatically when the app opens.
- **50% savings bonus with maturity period:** Eligible deposits (`Veckopeng` and `Hemmajobb`) spawn a pending bonus egg that hatches automatically after 30 days (configurable). Early withdrawals forfeit immature pending bonus using LIFO lot tracking.
- **Marginal 3-tier monthly interest:**
  - `0 – 200 kr`: 10% / month
  - `201 – 1 000 kr`: 5% / month
  - `Over 1 000 kr`: 2% / month
  - Accrues daily in the background and flashes in **whole kronor** when at least `1 kr` is added.
- **Editable savings goal:** Anyone can choose an emoji, name, and target amount with a live progress meter.
- **Synthesized Web Audio sound effects:** Coin clink, bonus pop, sparkle, and hatch fanfare with a mute toggle (no audio files required).
- **100% offline-capable & optional Google Sheets sync:** Runs locally out of the box, with a ready-made Google Apps Script backend (`apps-script/Code.gs`) and built-in offline SVG QR code sharing for syncing across phones and tablets.

## Local Testing

Serve the folder locally with Python (or open `index.html` directly):

```powershell
python -m http.server 8080 -d "path/to/Barn-Banken"
```

Then open `http://localhost:8080`. Inside **Föräldrameny (🔒) → Synk & Test**, use the built-in **PC-Testsimulator** (`+1`, `+7`, `+30` days) to test scheduled allowance payouts, interest flashes, and 30-day bonus hatching instantly.

## Optional Google Sheets Sync (Step 2)

1. Create a Google Sheet in your own Google Drive.
2. Go to **Extensions → Apps Script**, replace the default code with [`apps-script/Code.gs`](./apps-script/Code.gs), and click the **Save (disk icon / `Ctrl+S`)** button.
3. In **Project Settings (gear icon in left menu) → Script Properties**, add `FAMILY_PIN` with the 4-digit PIN chosen in the app and save.
4. Click the blue **Deploy** button (top right) → **New deployment**, click the **gear icon next to "Select type"** → **Web app**, set `Execute as: Me` and `Who has access: Anyone`, then click **Deploy**.
5. Click **Authorize access** and choose your account. If shown *"Google hasn't verified this app"*, click **Advanced → Go to [project] (unsafe) → Allow**.
6. Paste the `/exec` URL into **Föräldrameny (🔒) → Synk & Test**. Share the setup link or QR code with other family devices.

## Verification

```powershell
node tests/engine.test.js
```

## Author

Created by **Pholx**.
