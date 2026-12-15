# Imp Assets — do not delete

The designer's original artwork. The backend seed scripts read these folders to
build the icons and flags the app shows. Everything else (uploaded files,
`assets/activity-requirement-icons/`) is generated from here and can be rebuilt;
these folders cannot.

| Folder | Used for | Naming rule |
|---|---|---|
| `Activity Requirement Icons/` | Requirement icons on Create Hotspot and Hotspot Detail, per activity | `<Category>/<Activity>/<Requirement label>.svg` — the file name is the label shown in the app. Gathering activities are zips. |
| `Document Type Icons/` | Document type tiles on Verify Identity | `Passport.svg`, `Driver's License.svg`, `National ID.svg` — keep these exact names. |
| `Flag/` | Country flags on Verify Identity | `<Country name>.png`, matching the country name in the catalog (e.g. `Saudi Arabia.png`). |
| `Category Images/` | Category photo tiles on signup step 5 (interests copy their category's photo) | Display names (`Food and Drinks.png`, `Gathering.png`) — mapped to slugs in `IMAGES` in `services/user-service/src/seedInterestImages.js`. A new file name needs an entry there. |
| `Category Icons/` | Coloured chip icons on category filters (feed, hotspots, map) — API `iconUrl` | `Sports.svg`, `Music.svg`, `Tech.svg`, `Gathering.svg`, `Food.svg`, `Outdoor.svg`, `Gaming.svg`, `Art.svg` — mapped to slugs in `ICONS` in `services/user-service/src/seedCategoryIcons.js`. |

## After changing a file

Requirement icons (from the repo root, then in `services/hotspot-service`):

```bash
node tools/importActivityRequirementIcons.mjs
npm run seed -- --prune
npm run seed:activity-requirement-icons -- --force
```

A file named like `image 94 [Vectorized].svg`, or a new activity folder, first
needs an entry in `UNNAMED` / `ACTIVITY_SLUGS` in
`tools/importActivityRequirementIcons.mjs`.

Document type icons (in `services/user-service`):

```bash
npm run seed:document-icons -- --force
```

Flags (in `services/user-service`):

```bash
npm run seed:country-flags -- --force
```

Category images (in `services/user-service`, then in `services/hotspot-service`
so existing hotspots pick up the new URLs):

```bash
npm run seed:interest-images -- --force
npm run refresh:hotspot-urls
```

Category icons (in `services/user-service`):

```bash
npm run seed:category-icons -- --force
```

A flag for a country that is not in the catalog is reported and skipped. Add the
country and its document types to `COUNTRIES` / `DOCUMENT_TYPES` in
`services/user-service/src/seed.js` first, then run `npm run seed:countries`.
