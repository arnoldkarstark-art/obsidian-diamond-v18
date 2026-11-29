# EngineBola soccer reports in Dawn

The dedicated Polymarket scanner runs twice an hour. It starts with upcoming Polymarket soccer matches, verifies each fixture against Engine Bola's data, and runs the Standard model using the learned weights and history from `data/memory.json`. It refreshes predictions closer to kickoff when confirmed lineups may be available.

The [automatic forecast feed](https://raw.githubusercontent.com/arnoldkarstark-art/obsidian-diamond-v18/main/data/polymarket_soccer.json) is used by the website and Dawn. It contains the fixture, score-model probabilities, lineup status, verified contract IDs, and YES ask snapshots. The bookmaker-anchored flag indicates when the model used sportsbook odds.

## Run a report

Open Ubuntu in WSL and run this from the Engine Bola checkout.

~~~bash
dawn strategy launch scripts/dawn_soccer_report.py --name enginebola-soccer --budget 10
dawn strategy logs enginebola-soccer --tail 100
~~~

Use a distinct run name if you want to keep multiple reports. You can also print the report directly.

~~~bash
python3 scripts/dawn_soccer_report.py
~~~

The one-pass report checks current order books and fees for 10 simulated shares per outcome. It prints the single strongest paper candidate per fixture when the model probability exceeds the all-in quoted cost by at least 5 percentage points. Otherwise it passes. The threshold is configurable for direct runs with `--min-edge-pp`. The report uses read-only market requests.

The report revalidates the published contract IDs, league, ordered teams, and kickoff. It skips stale forecasts, closed markets, and engine vetoes. Missing quotes or fees cannot qualify as paper candidates.

## Polymarket mode on Engine Bola

### Paper Trading and Live Trading

The hosted Polymarket scanner also runs the US$10 paper account after each forecast scan. **Paper Trading** shows the available simulated balance, held positions, settled P&L, and the reasons candidates were skipped. The ledger is stored in `data/polymarket_paper.json`. There is one entry per fixture. After confirmed lineup checks, the highest-calibrated candidate in an eligible fixture still needs a fresh matching token book, adequate depth, at most a 6¢ top-of-book spread, at least a 4 pp edge after fees, and a minimum order that fits the paper risk limit.

The initial simulation allows one concurrent position and caps cost at 32% of equity to test minimum-order feasibility for a US$10 balance. At US$25 the limits are two positions and 15% per fixture. At US$50 they are three positions and 10% per fixture. Expanded phases cap combined exposure at 30%. The paper sizing uses quarter Kelly with the verified market minimum and model edge as constraints. Settled payouts update available capital and repeat scans preserve prior entries.

**Live Trading** reads soccer positions and recent trades for a public Polymarket profile address. The tab reads public account data directly from Polymarket. It does not receive a wallet key or submit orders.

Select **Polymarket** next to the Engine Bola title. **Soccer Matches** opens with the automatically generated forecasts, plus the indicative YES asks from the last scan. The scan covers the next 24 hours.

**Polymarket Memory** automatically records these forecasts and tracks contract settlements in a separate shared ledger. Legacy snapshots from the current browser are still visible. The website reads the published JSON from the repository so it receives scheduled data updates independently of GitHub Pages builds.

Market discovery follows the soccer tag and the [Gamma keyset documentation](https://docs.polymarket.com/api-reference/markets/list-markets-keyset-pagination). The [Polymarket Agents repository](https://github.com/Polymarket/agents/blob/main/agents/polymarket/gamma.py) provides reference examples for nested event and market payloads.
