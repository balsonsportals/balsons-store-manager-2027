# BALSONS JTRWF Store Portal — Google Apps Script Production Deployment

1. Open https://script.google.com and create a new Apps Script project named `BALSONS JTRWF Store Portal Backend`.
2. Replace `Code.gs` with `/apps-script/Code.gs` and update `appsscript.json` with `/apps-script/appsscript.json` (enable **Project Settings -> Show "appsscript.json" manifest file in editor** first).
3. Click **Deploy -> New deployment -> Web app**:
   - Execute as: `Me`
   - Who has access: `Anyone` (required so your cloud-hosted Store Portal server can push dual-sync writes automatically).
4. Copy the generated `https://script.google.com/macros/s/.../exec` Web App URL.
5. Configure the URL in **either** (or both) places:
   - **Cloud Environment Variable (Recommended)**: Set `APPS_SCRIPT_URL` in Render / Railway / Cloud Run / `.env` so the server automatically dual-records every transaction and auto-hydrates from the Google Sheet on cold restarts.
   - **In-Portal UI**: Sign in as **Admin**, open **Dual Sync & Admin**, paste the Web App URL, and click **Test & Save Apps Script Connection**.
