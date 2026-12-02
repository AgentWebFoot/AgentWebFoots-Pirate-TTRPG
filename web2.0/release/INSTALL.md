# Install Pirate Web 2.0 in Travelers Tavern

This bundle installs Pirate Web 2.0 alongside the existing Pirate project. The new hub opens at `/games/PirateSystem/index.html` and uses Travelers Tavern session cookies and Pirate roles. Its API is at `/pirate-system/api`. Links under `/games/PirateV2/` and `/games/piratettrpg/` redirect to the new pages, and calls to the earlier API URLs use the same save store. The bundle includes the campaign board, updated sheets and builders, ship combat, Compendium, and their runtime assets.

## Install in a website checkout

1. Use Node.js 22 or later and a clean branch in the `travelers-tavern-website` repository.
2. Use a checkout from before the Web 2.0 integration. Extract this archive and run the following commands from the extracted directory. Substitute the path to your website checkout.

   ```sh
   node install.mjs /path/to/travelers-tavern-website --dry-run
   node install.mjs /path/to/travelers-tavern-website
   npm --prefix /path/to/travelers-tavern-website/backend/pirate-v2 ci --omit=dev
   ```

3. Set `PIRATE_V2_STATE_DIR` on the Travelers Tavern backend to an absolute, writable directory outside the public web root. Use an empty directory for the initial install. The service stores the Web 2.0 saves, campaigns, compendium edits, and artwork there. Use one backend process for this file-backed release and include the directory in your backups.
4. Build the website through its usual `npm run build` command and restart its backend with the new environment variable. Apply the included proxy block to the active Nginx virtual host if it differs from the checked-in config. Run `nginx -t` before reloading Nginx. The API and static pages must share the same browser-facing origin.
5. Sign in, open **Pirate TTRPG** from Projects, create a campaign, and click **Launch Game**. Join with a second signed-in account and check chat, scene updates, and artwork.

When developing locally, you can open `http://localhost:5000/games/PirateSystem/index.html` through the Travelers Tavern backend. It serves the installed public assets and API on the same port.

## Accounts and existing content

The existing Travelers Tavern Pirate Settings continue to manage roles. The bundle starts a separate Web 2.0 data store and browser-save namespace. Existing site saves, favorites, Compendium edits, and mock campaigns require an explicit migration. Characters, NPCs, and expansions can also be moved using their existing export and import controls. The package includes rule and Compendium seed files from the Web 2.0 project.

The installer adds the Web 2.0 assets alongside the legacy tools, mounts the API, and updates the Projects link, sign-in redirect, and checked-in Nginx configuration. It also updates the local proxy on checkouts with a Vite config. Review those changes on the installation branch before deploying. To roll back, revert the website changes and restore the prior proxy configuration. Keep the state directory if you plan to use its Web 2.0 data again.
