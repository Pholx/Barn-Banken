# 🐷 Barn-Banken

A playful, offline-first **Progressive Web App (PWA)** designed as a digital piggy bank for young children in a cashless world — built with zero frameworks, zero external CDNs, no tracking, and no hardcoded personal data.

**[🚀 Open Barn-Banken (Live PWA)](https://pholx.github.io/Barn-Banken/)**

`Vanilla HTML5 · CSS3 · JavaScript` · `100% Offline PWA` · `Multi-Child` · `Optional Google Sheets Sync`

> [!NOTE]
> The app interface is written in **Swedish** because it is tailored for young Swedish-speaking children. All code, comments, and tests are in English.

---

## ✨ Features

- **Two clear buckets:** **Spendera** (spend now) and **Spara** (long-term savings).
- **Interactive coin & banknote sorter:** Drag-and-drop (or tap) Swedish `10 kr` coins and automatically scaled `50 / 100 / 500 kr` banknotes, including a **`💱 Växla`** button to break bills into smaller change with undo support.
- **Scheduled weekly allowance:** Parents pick the weekday and payout time under the PIN-protected menu; pending allowances queue automatically until the child opens the app.
- **50% savings bonus with maturity eggs:** Deposits from **Veckopeng** (allowance) and **Hemmajobb** (chores) spawn a pending bonus egg that hatches automatically after 30 days (configurable). Early withdrawals from **Spara** forfeit immature bonus using LIFO lot tracking and show a clear impact preview first.
- **Marginal 3-tier monthly interest** (accrued daily, displayed and flashed in whole `kr`):

  | Balance tier | Monthly rate |
  | --- | ---: |
  | `0 – 200 kr` | **10%** / month |
  | `201 – 1 000 kr` | **5%** / month |
  | `Over 1 000 kr` | **2%** / month |

- **Editable savings goal:** Pick an emoji, goal name, and target amount with a live progress bar.
- **Synthesized Web Audio effects:** Coin clink, bonus pop, sparkle, and hatch fanfare — generated locally with no audio files and a quick mute toggle.
- **Multi-child profiles & optional PIN:** Switch between multiple children on the same device. PIN protection is optional in local-only mode (required for Google Sheets sync) and includes dual **Glömt PIN?** recovery (live check against `FAMILY_PIN` when synced, or an adult math challenge when local).
- **Offline QR sharing & camera scanning:** Generate share links and SVG QR codes completely offline (pure JS, no external libraries) to pair additional phones and tablets.

---

## 💾 Data Storage, Sync & Backups

### Local-Only Mode (Default)
- All data stays in your browser's `localStorage` on your device. Nothing is sent anywhere.
- Use **Föräldrameny (🔒) → Synk & Test → Säkerhetskopia & Återställning** to export or import a JSON backup file at any time.

### Google Sheets Sync & Automatic Backups
When connected to your own Google Sheet via [`apps-script/Code.gs`](./apps-script/Code.gs), all data is stored exclusively in your private Google Drive. No third-party server sits between your devices and Google.

| Sheet tab | Purpose | Behavior |
| --- | --- | --- |
| **`State`** | Current balances, goal, settings & lots (`StateJSON`) | Updated on every sync |
| **`Historik`** | Human-readable transaction log (newest first) | Rebuilt on every sync (capped at latest 250 transactions in the app) |
| **`BackupLogg`** | Permanent event backup (**oldest → newest**, top-to-bottom) | **Append-only** — writes only new events to the next empty row, deduplicated by `TxID`. Never deletes or overwrites old rows. |
| **`DagligBackup`** | Full daily restore point (`StateJSON`) | **Append-only** — saves 1 complete snapshot per calendar day. |
| **`Borttaget_YYYY-MM-DD_HHmm`** | Archive created during the 2-step reset | Keeps old `State` & `Historik` safe; `BackupLogg` and `DagligBackup` stay untouched. |

> [!TIP]
> **Why does Apps Script ask for *"Who has access: Anyone"*?**
> That setting only lets your phone/tablet reach the Web App endpoint without signing in to Google inside the PWA. Your actual Google Sheet stays **private** on your Drive, and every read/write request is rejected unless it matches your secret 4-digit `FAMILY_PIN`.

Backup tabs run inside an isolated `try/catch` block in `Code.gs`, so a backup error can never block normal `State` / `Historik` sync.

### Multi-Device Sync Safety
- **Server-side stale-write guard (`updatedAt`):** `Code.gs` rejects writes if a newer `State` already exists in the sheet, returning `{ conflict: true, state }` so the older device automatically refreshes instead of overwriting newer purchases.
- **Auto-refresh on resume & Parent Menu:** Returning a backgrounded PWA to the foreground (`visibilitychange`) or opening the PIN-protected Parent Menu automatically fetches fresh balances (throttled).
- **Offline retry:** If a save fails while offline, the app queues a retry and pushes automatically as soon as connectivity returns (`online` event).
- **Read-only flash viewing:** Opening **Spara** to celebrate new interest or hatched bonus marks the flash as seen locally without writing back to Google Sheets.

---

## 🛠️ Setting Up Google Sheets Sync (6 Steps)

> You can also open this guide inside the app (**Föräldrameny (🔒) → Synk & Test → Så kopplar du Google Sheets**) and copy `Code.gs` with a single tap.

1. Create a new empty **Google Sheet** in your Google Drive (e.g., *"Barn-Banken"*).
2. Open **Extensions → Apps Script** (*Tillägg → Apps Script*), delete the default code, paste [`apps-script/Code.gs`](./apps-script/Code.gs), and click **Save (💾 / `Ctrl+S`)**.
3. Open **Project Settings (⚙️)** (*Projektinställningar*) → **Script Properties** (*Skriptegenskaper*) → add:
   - Property: `FAMILY_PIN`
   - Value: your 4-digit PIN chosen in the app
   - Click **Save script properties**.
4. Click the blue **Deploy** button (*Implementera*) → **New deployment** (*Ny implementering*). Click the **gear icon (⚙️)** next to *"Select type"* → **Web app** (*Webbapp*):
   - Execute as (*Kör som*): **Me** (*Jag*)
   - Who has access (*Vem har åtkomst*): **Anyone** (*Alla*)
   - Click **Deploy** (*Implementera*).
5. Click **Authorize access** and choose your Google account. If Google shows *"Google hasn't verified this app"* (normal for your own private script), click **Advanced → Go to [project name] (unsafe) → Allow**.
6. Copy the generated Web App URL (ending in `/exec`) and paste it into **Föräldrameny (🔒) → Synk & Test → Google Sheets-synk**, then tap **Spara & synka**.

### Updating `Code.gs` Later (Keeps the Same `/exec` URL)

1. Open your Sheet → **Extensions → Apps Script**, replace the code with the latest [`apps-script/Code.gs`](./apps-script/Code.gs), and press **Save (`Ctrl+S`)**.
2. Click **Deploy → Manage deployments** (*Implementera → Hantera implementeringar*) → **Edit (✏️)**.
3. Under **Version**, choose **New version** (*Ny version*) → click **Deploy** (*Implementera*).

> [!IMPORTANT]
> Do **not** create a *New deployment* when updating — editing the existing deployment keeps your exact `/exec` URL, so phones and tablets need zero reconfiguration.

### Pairing a Second Phone or Tablet

1. On the first device, open **Föräldrameny (🔒) → Synk & Test → Dela till annan mobil / platta**.
2. On the second device, open Barn-Banken, select **📱 Redan barn tillagt?**, and scan the QR code or paste the share link.
3. For a second child, use a separate Google Sheet and Web App URL — each child profile stays completely isolated.

---

## 📁 Project Structure

```text
Barn-Banken/
├── index.html              # Mobile-first PWA markup & modals
├── manifest.json           # PWA manifest (relative "./" id, maskable icons)
├── service-worker.js       # Offline asset caching
├── css/
│   └── style.css           # Responsive theme (phone, tablet & desktop)
├── js/
│   ├── engine.js           # Pure calculation engine (interest, bonus, lots, coins)
│   ├── audio.js            # Web Audio API sound effects
│   ├── qr.js               # Offline pure-JS SVG QR generator (v1–10, ECC L)
│   ├── sync.js             # Multi-child localStorage + Google Apps Script sync
│   └── app.js              # UI controller, drag-and-drop & QR scanner
├── icons/
│   ├── icon-192.png        # App icon 192×192
│   └── icon-512.png        # App icon 512×512
├── apps-script/
│   └── Code.gs             # Google Apps Script backend & append-only backups
└── tests/
    └── engine.test.js      # Automated Node assert tests (11 suites)
```

---

## 🧪 Local Testing & Verification

Serve the project folder locally with Python:

```powershell
python -m http.server 8080 -d "path/to/Barn-Banken"
```

Open `http://localhost:8080` and optionally enable simulation mode during onboarding (or inside **Föräldrameny (🔒) → Synk & Test → PC-Testsimulator**) to fast-forward `+1`, `+7`, or `+30` days without affecting live Google Sheets data.

Run the automated test suite:

```powershell
node tests/engine.test.js
```

---

## 👤 Author

Created by **Pholx**.
