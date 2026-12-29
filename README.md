# FutureSightMTG

A Magic: The Gathering card finance site that updates itself every morning.

Every day at about 8:30 am Central, GitHub runs `scripts/update.mjs`. That's after MTGJSON's daily files go live, around 9 am Eastern. The script:
1. Reads card details and pictures from [Scryfall](https://scryfall.com).
2. Reads 90 days of daily TCGplayer and Card Kingdom prices for every card from [MTGJSON](https://mtgjson.com).
3. Adds them to the site's own price history, which it keeps for a year.
4. Rebuilds the site's data, and GitHub puts the updated site live.

You don't need to do anything after setup.

## What updates on its own

| Part of the site | How it updates |
|---|---|
| Hot cards: Today, 7 days, 30 days | Worked out from TCGplayer prices for every card in Magic, with Card Kingdom's move shown beside each one. Rares and mythics only, plus special printings (foils, promos, showcase, borderless, Secret Lair) of lower rarities. No basic lands except Secret Lair ones. |
| Good Specs | Rares and mythics over $3 that fell at least 35% and now sit at the bottom of their range. |
| Price history chart in each card's popup | TCGplayer and Card Kingdom lines for the printing pictured, with 30 days, 6 months and 1 year buttons. |
| Headline story and the fan of cards | The week's biggest jump among cards over $10. |
| News | Pulled from RSS feeds (Draftsim, MTG Rocks, Wizards). |
| Card pictures and prices | Come with the data, so they load instantly. Each picture is the printing its price belongs to. |
| Best sellers, 7 days | Only with the optional Claude step (below), which fetches 20 cards. Without it, the built-in list stays, labeled with its date. |

**From the first run:** MTGJSON provides 90 days of prices, so Today, 7 days, 30 days and Good Specs all work right away. So does the 30-day chart.

**Over time:** MTGJSON only keeps 90 days, so the 6-month chart fills in about three months after launch and the 1-year chart about nine months after. The site keeps every day it collects. Until then, the chart says when its history starts.

## Setup (about 20 minutes, free)

1. **Make a GitHub account** at github.com if you don't have one.
2. **Create a repository.** Click **+**, then **New repository**. Name it `futuresightmtg`, choose **Public** (GitHub Pages is free for public repositories), and click **Create repository**.
3. **Upload the files.** On the new repository's page, click **uploading an existing file**. Drag in everything from this folder: `site`, `scripts`, `config.json`, `README.md`, and the hidden `.github` folder.
   - To show hidden folders: on a Mac, press Cmd+Shift+. in Finder. On Windows, turn on **View > Show > Hidden items**.
   - If `.github` doesn't show in your file list afterwards: click **Add file > Create new file**, type `.github/workflows/daily.yml` as the name, paste in the contents of `daily.yml`, and commit.
   - Click **Commit changes**.
4. **Turn on GitHub Pages.** Go to **Settings > Pages**. Under **Build and deployment**, set **Source** to **GitHub Actions**.
5. **Run it once.** Go to the **Actions** tab. If asked, click to enable workflows. Click **Daily update**, then **Run workflow**. It takes about 5 to 10 minutes, because it downloads several large price files. When it turns green, your site is live at `https://YOUR-USERNAME.github.io/futuresightmtg/`.

From then on it runs every morning by itself. It also runs whenever you change a file in the repository.

## Using FutureSightMTG.com

1. Buy the domain from a registrar such as Namecheap, Cloudflare or Porkbun.
2. In GitHub, go to **Settings > Pages > Custom domain**, type `futuresightmtg.com` and save.
3. At your registrar, add the DNS records GitHub shows you. GitHub's guide is linked on that page.
4. Once GitHub confirms the domain, tick **Enforce HTTPS**.

## Optional: let Claude add best sellers, news and spec notes

With this turned on, each morning's run asks Claude, using web search, for:
- 20 of this week's best-selling singles.
- Up to six fresh news stories.
- A better-written headline.
- A reason to buy and a risk for each spec.

It never uses cardcenteringtool.com.

1. Create an API key at console.anthropic.com and add a few dollars of credit. This is billed separately from a Claude.ai plan. Expect a few cents to about 25 cents a day, depending on the model and how much it searches.
2. In your GitHub repository, go to **Settings > Secrets and variables > Actions > New repository secret**. Name it `ANTHROPIC_API_KEY`, paste the key, and save.

To turn it off, delete the secret.

## Changing the rules

Edit `config.json` in GitHub (click the file, then the pencil icon), then commit. The next run uses the new values.
- `minPrice`: cheapest card shown in Hot cards (default $2).
- `windows`: for each of Today, 7 days and 30 days, the smallest % and $ move that counts.
- `moversPerList`: how many cards per list (default 40).
- `specs`: how many specs, the minimum price and the minimum drop.
- `historyDays`: how many days of prices to keep (default 366, a year).
- `chartMinPrice`: the cheapest card that gets a history chart (default $0.50).
- `newsFeeds`: RSS feeds to pull news from. A feed that stops working is simply skipped.
- `claude.model`: which Claude model the optional step uses.

## If something goes wrong

- **A red X in the Actions tab** means a run failed. The site keeps the previous day's data. Click the run to see which step failed. If MTGJSON or Scryfall was down that morning, the next day's run catches up.
- **GitHub warns that an action version is outdated.** In `daily.yml`, raise the number after `@` (for example `actions/checkout@v5` to `@v6`) to the version GitHub suggests.
- **GitHub emails that the schedule was paused.** This can happen when a repository has no activity for a while. Go to **Actions > Daily update** and click **Enable workflow**.
- **A list looks empty.** The run log prints lines like `price history: 90 day(s)` and `week: 80 movers`, which show what it found.

## Credits and terms

- Card data and images come from [Scryfall](https://scryfall.com). Scryfall asks that you credit them and don't put their data behind a paywall, so keep the site free to view.
- Prices come from [MTGJSON](https://mtgjson.com), which is free and open source under the MIT license.
- FutureSightMTG is unofficial fan content and isn't affiliated with Wizards of the Coast, MTGJSON, TCGplayer, Card Kingdom, Scryfall or any store.
- Prices are for information only and are not financial advice.

## Test it on your own computer (optional)

With Node 22 installed:

```
node scripts/update.mjs
cd site && python3 -m http.server
```

Then open http://localhost:8000.
- The first command downloads about 1 GB of files.
- Double-clicking `site/index.html` also works, but it uses the built-in data and shows no history charts.
