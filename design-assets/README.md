# Design assets

Files that belong to the wedding but not to the website: print artwork, QR codes, reference images. Nothing here is imported by the site or deployed. Netlify publishes only the build output, which comes from `public/` (copied as is) and the files `src/` imports.

This repo is public, so don't add anything showing guests' names or addresses.

| Folder | Contents |
|--------|----------|
| `qr-codes/` | QR codes for print |
| `invitations/` | Save-the-date and New York invitation artwork |
| `reference/` | Screenshots kept for reference |
| `unused-photos/` | Photos no page uses. To use one, move it to `src/assets/images/` and import it |

## QR codes

| File | Opens |
|------|-------|
| `qr-france-rsvp.svg` (black), `.png` (Prussian Blue) | `https://sargaux.com/france/rsvp`, through the login if needed |
| `qr-sargaux-square.svg`, `-circle.svg`, `-circle-tighter.svg` | `https://sargaux.com` |
