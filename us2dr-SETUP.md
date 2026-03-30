# US2DR — Setup Guide

## Architecture
- **Cloudflare Worker** (`worker.js`) — scrapes SuperCasas.com, stores in KV, proxies Claude API
- **Cloudflare Pages** (`index.html`) — the investor-facing site
- **Claude API** — generates English investment analysis per listing

## Step 1: Create Cloudflare KV Namespace
1. Go to Cloudflare dashboard → Workers & Pages → KV
2. Create a namespace called `US2DR_KV`
3. Copy the namespace ID

## Step 2: Deploy the Worker
1. Go to Workers & Pages → Create → Worker
2. Name it `us2dr`
3. Paste the contents of `worker.js`
4. Go to Settings → Variables:
   - Add KV Namespace Binding: Variable = `US2DR`, Namespace = `US2DR_KV`
   - Add Secret: `ANTHROPIC_API_KEY` = your sk-ant-... key
5. Go to Triggers → Cron Triggers → Add: `0 6 * * *` (daily at 6am UTC)
6. Deploy

## Step 3: Deploy the Site
1. Go to Workers & Pages → Create → Pages
2. Upload `index.html` as a direct upload
3. Name the project (e.g., `us2dr`)
4. You'll get a URL like `us2dr.pages.dev`

## Step 4: Configure the Site
1. Open your Pages URL
2. Click Settings in the nav
3. Enter your Worker URL (e.g., `https://us2dr.YOUR-NAME.workers.dev`)
4. Enter your Anthropic API key
5. Save

## Step 5: First Scrape
1. Visit: `https://us2dr.YOUR-NAME.workers.dev/api/scrape`
2. Wait ~2-3 minutes (it scrapes 19 regions with rate limiting)
3. You should see a JSON response with how many listings were found
4. Refresh your Pages site — listings should appear

## Step 6: Analyze Listings
1. Browse to a listing on the site
2. Click "Generate Investment Analysis"
3. Claude will analyze and the page will update with the full breakdown

## Daily Operation
- The cron trigger runs daily at 6am UTC
- New listings are added automatically
- Existing listings are preserved (no duplicates)
- Analysis is done on-demand per listing (not automatic, to control costs)

## Costs
- Cloudflare Worker: Free tier (100K requests/day)
- Cloudflare KV: Free tier (100K reads/day, 1K writes/day)
- Cloudflare Pages: Free
- Claude API: ~$0.02-0.03 per listing analysis
  - 100 listings analyzed = ~$2-3
  - Only analyzed when you click the button

## Regions Scraped
Santo Domingo Este, Norte, Oeste | Punta Cana | Bávaro | Sosúa | Cabarete
Las Terrenas | Puerto Plata | Santiago | + Villas and Apartments in tourist areas

To add more regions, edit the SCRAPE_TARGETS array in worker.js.
