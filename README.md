# BALSONS JTRWF Store Portal (Online & Git-Deployable)

Online, Git-deployable **BALSONS JTRWF Store Portal** built to mirror the **BALSONS Gate Entry Portal REV06** architecture, featuring **Mandatory Dual Sync & Dual Recording** between the Portal Database and Google Sheets.

## Core Modules
1. **Material Issue & Return**: Issue consumables and returnable tools/equipment with live stock checks, `MIS-YYYY-NNNN` slip generation, overdue returnable tracking, and partial/full returns (`GOOD` / `DAMAGED` / `LOST` condition handling).
2. **Item Master & Stock Balance (+ GRN Inward)**: Real-time stock balance, bin/rack locations, low-stock & out-of-stock alerts, bulk Excel/Google Sheets TSV paste import (`public/Item_Master_Template.tsv`), and Goods Receipt Note (`GRN-YYYY-NNNN`) stock inward.
3. **Printable Store Slips**: BALSONS-branded A4/A5 print-ready **GRN**, **Material Issue Slip (MIS)**, and **Material Return Slip (RET)** with dual signature blocks.
4. **Stock Audit & Digital Sign-Off**: Physical count vs. system balance variance reconciliation, optional adjustment posting, role-based digital handover sign-off (`Admin` & `Store Keeper`), full audit trail, and CSV exports.
5. **Mandatory Dual Sync & Dual Recording (Portal DB + Google Sheets)**:
   - **Server-Side Auto Dual-Write (`apps-script/Code.gs`)**: Every transaction writes atomically to `store-db.json` AND immediately dual-records to all 7 Google Sheet tabs (`Item_Master`, `Stock_Transactions`, `Returnable_Ledger`, `Stock_Audits`, `Audit_History`, `SignOffs`, `Processed_Local_Tx`) via `LockService`-protected Google Apps Script.
   - **Direct Google Sheets OAuth 2.0 (Browser GIS)**: Pre-configured with the existing BALSONS OAuth Client ID to create a new JTRWF Store Sheet, push all registers, or pull `Item_Master` directly from Sheets.
   - **Cloud Cold-Start Auto-Hydration**: When deployed on cloud platforms with ephemeral disks (e.g., Render free tier), setting `APPS_SCRIPT_URL` + `AUTO_HYDRATE_FROM_SHEET=true` automatically restores the Portal DB from Google Sheets on restart.
   - **Offline Browser Queue**: Queues transactions in `localStorage` if connectivity drops and replays them idempotently (`Processed_Local_Tx`) when back online.

## Quick Start (Local)
Requires **Node.js 18+** (zero external npm packages needed):
```bash
npm start
# Open http://localhost:3001
```
Run the automated verification suite:
```bash
npm test
```

## Git Deployment (Render / Railway / Fly.io / Cloud Run)
1. Push this folder to a GitHub/GitLab repository:
   ```bash
   git init
   git add .
   git commit -m "Initial BALSONS JTRWF Store Portal with Mandatory Dual Sync"
   git branch -M main
   git remote add origin <your-git-repo-url>
   git push -u origin main
   ```
2. **Deploy Google Apps Script first** (see `apps-script/DEPLOY.md`) and copy the Web App URL (`https://script.google.com/macros/s/.../exec`).
3. **Deploy on Render** (using the included `render.yaml` Blueprint) or **Railway / Cloud Run** (using `Dockerfile` or `npm start`):
   - Set environment variable `APPS_SCRIPT_URL` to your deployed Web App URL.
   - Keep `AUTO_HYDRATE_FROM_SHEET=true` and `MANDATORY_DUAL_SYNC=true`.
   - Set a persistent `SESSION_SECRET` (any random 32+ char string).
   - For Google OAuth in the browser, add your live deployed domain (e.g., `https://balsons-store.onrender.com`) to **Authorized JavaScript origins** in Google Cloud Console for the BALSONS OAuth Client ID.
4. Open your live URL, initialize separate **Admin** and **Store Keeper** passcodes, and verify the green **Dual-Sync Active** badge in the top bar.
