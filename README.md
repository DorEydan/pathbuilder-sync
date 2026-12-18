# Pathbuilder Sync

A userscript that syncs the characters you save locally in [Pathbuilder 2e Web](https://pathbuilder2e.com/app.html)
between your devices through a **private** GitHub repository. No Pathbuilder login or upgrade needed.

- **Opening Pathbuilder:** a short "Syncing characters…" screen downloads what changed on your other devices,
  before you can open a character.
- **While you play:** whatever Pathbuilder saves is uploaded within about a minute, or right away when you switch
  away from the tab.
- **Another device saved something:** the status pill in the top-right corner says **"Newer on tablet"** with a
  **Reload** button. Nothing is downloaded into an open character behind your back.
- **Same character changed on two devices** (or an older copy, for example from a restored backup): nothing is
  overwritten. The synced version keeps the name, and this device's version appears next to it as
  **"Name (legion copy 12-19 21:30)"**. Delete the one you don't want.
- **Pathbuilder also open on another device:** the pill says **"Open on tablet"**.
- **History:** every change is a commit in the repo, so any older version can be recovered.

Only someone with a GitHub token for the repo can change it. Each device keeps its own token in the userscript
manager. The token is entered in a browser dialog, not on the Pathbuilder page.

## Setup (once per device)

### 1. Create a token for the device
1. Open <https://github.com/settings/personal-access-tokens/new> (signed in as the repo owner).
2. **Token name:** `pathbuilder-sync <device>` (e.g. `pathbuilder-sync tablet`). **Expiration:** 1 year (put a
   reminder in your calendar).
3. **Repository access:** *Only select repositories* → `pathbuilder-characters`.
4. **Permissions → Repository permissions → Contents:** *Read and write*. (Metadata: read-only is added
   automatically.) Nothing else.
5. **Generate token** and copy it. Use one token per device, so a lost device's token can be revoked on its own.

### 2. Install the script
- **Windows (Chrome or Edge):** install the [Tampermonkey](https://www.tampermonkey.net/) extension. In Chrome,
  also turn on **Allow user scripts** for Tampermonkey (Extensions → Tampermonkey → Details) if it asks.
- **Android tablet:** install **Firefox**, then add the **Violentmonkey** (or Tampermonkey) add-on in Firefox.
  Chrome for Android cannot run userscripts.

Then open this link in that browser and confirm the install:
<https://raw.githubusercontent.com/DorEydan/pathbuilder-sync/main/pathbuilder-sync.user.js>

If your userscript manager has its own cloud sync, leave **"sync script storage/values"** off. Each device must
keep its own token.

### 3. Connect it
1. Open <https://pathbuilder2e.com/app.html>.
2. Click the pill in the top-right corner (**Sync not set up → Set up**).
3. Fill in:
   - **This device's name:** `legion`, `9900` or `tablet` (a different name on each device)
   - **GitHub repo:** `DorEydan/pathbuilder-characters`
   - **GitHub token:** **Paste token…**, then paste it into the browser's dialog
4. **Save**. The token's access is checked first, and only then are the settings stored. Then **Reload**.

**First device with existing characters:** make a backup anyway before the first sync
(Menu → Backup/Restore → export).

## The status pill
| Pill | Meaning |
|---|---|
| **Synced 21:30** | Everything is uploaded and up to date. |
| **Saving…** | Pathbuilder just saved; it uploads within a minute. |
| **Newer on tablet · Reload** | Another device saved. Reload when convenient (your own changes keep uploading). |
| **Open on tablet** | Pathbuilder is also open there. Avoid editing the same character in both places. |
| **Uploads only · Reload** | The startup sync didn't finish (offline, skipped, or another Pathbuilder tab is open in this browser). Your changes upload; reload to get the others'. |
| **Reload to confirm** | Several deletions, or deleted characters coming back, need your answer. You're asked on reload. |
| **Offline** / **Paused until…** | No connection, or GitHub asked to slow down. Changes wait and upload later. |
| **Sync error · Details** | Click for the message and the recent activity log. |

## Questions you may get
- **"Items synced before are missing here":** you deleted several characters at once, or this browser's data was
  cleared. *Restore them here* is the safe choice. *Delete them everywhere* deletes them on all devices (they stay
  recoverable from the repo history).
- **"Deleted characters are back on this device":** they were deleted on another device but exist here, for
  example after restoring a backup. Choose *Keep them deleted* or *Bring them back everywhere*.

## Recovering an old version
In the repo on GitHub, open `chars/<id>.json` → **History**, and pick the version you want. If two devices changed
the same portrait, folder or custom pack, the losing version is kept in the repo under `recovered/`.

## Files in the data repo
| Path | Contents |
|---|---|
| `chars/<id>.json` | One character: `{"save": ..., "meta": ...}`, exactly what Pathbuilder stores. |
| `portraits/<id>.txt`, `folders/<id>.json` | Portraits and folders. |
| `custom/<id>.txt`, `custombg/<id>.txt` | Custom content. |
| `{"deleted":true}` (as file content) | A deleted item. |
| `recovered/…` | Losing sides of portrait, folder or custom conflicts. |
| Branches `presence/<device>` | "Pathbuilder is open on this device" markers (not character data). |

## Development
- `tests/sync.test.cjs`: drives the sync engine as several devices against a throwaway branch of the real repo:
  `$env:GH_TOKEN = (gh auth token); node tests/sync.test.cjs`
- `tests/browser-shim.js`: fake GitHub and GM_* functions, for running the script in a plain browser tab.
