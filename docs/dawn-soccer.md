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

The one-pass report checks current YES and NO token order books and fees for 10 simulated shares per outcome. It selects one paper candidate per fixture, preferring Tier A and then the largest after-fee edge. The default edge threshold is 4 percentage points. Older forecast files can still be read. The report uses read-only market requests.

The report revalidates the published contract IDs, league, ordered teams, and kickoff. It skips stale forecasts, closed markets, and engine vetoes. Missing quotes or fees cannot qualify as paper candidates.

## Polymarket mode on Engine Bola

### Paper Trading and Live Trading

The hosted Polymarket scanner also runs the US$10 paper account after each forecast scan. **Paper Trading** shows the available simulated balance, held positions, settled P&L, and the reasons candidates were skipped. The ledger is stored in `data/polymarket_paper.json`. There is one entry per fixture. After confirmed lineup checks, the highest-calibrated candidate in an eligible fixture still needs a fresh matching token book, adequate depth, at most a 6¢ top-of-book spread, at least a 4 pp edge after fees, and a minimum order that fits the paper risk limit.

The initial simulation allows one concurrent position and caps cost at 32% of equity to test minimum-order feasibility for a US$10 balance. At US$25 the limits are two positions and 15% per fixture. At US$50 they are three positions and 10% per fixture. Expanded phases cap combined exposure at 30%. The paper sizing uses quarter Kelly with the verified market minimum and model edge as constraints. Settled payouts update available capital and repeat scans preserve prior entries.

**Live Trading** reads soccer positions and recent trades for a public Polymarket profile address. The tab reads public account data directly from Polymarket. It does not receive a wallet key or submit orders.

Select **Polymarket** next to the Engine Bola title. **Soccer Matches** shows verified forecasts up to 48 hours ahead. Cards compare the calibrated Standard probabilities with live or cached quotes. NO on the away, home, or draw contract represents 1X, X2, or 12 for a normal 1X2 settlement. Browser NO prices are indicative complements of the YES bid. Dawn reads the actual NO order book.

**Analisa** opens the full match detail inside Polymarket mode. Upcoming cards refresh their contract quotes and Standard analysis. Memory cards use the forecast and quotes recorded at entry for their thesis, with live detail available separately for context. The drawer can show stored analysis when the live sources fail.

For the hosted paper account, fatigue halves the per-fixture cost cap. A team-specific injury shock blocks YES on that team and NO on its opponent. The draw and NO on the draw can still qualify. Legacy global injury flags with unknown team attribution block both directional exposures until a new scan supplies the team flags.

The thin-data adjustment blends 30% of the normalized Polymarket midpoint probabilities into the signal forecast. A missing or crossed midpoint blocks that adjustment and its paper signal. Standard's balanced-match, drift, and home-fortress vetoes block the affected sides. Confirmed lineups, xG coverage, confidence, and the 80¢ all-in ceiling determine Tier A eligibility. Displayed sizes use quarter Kelly with 1u equal to 1% of a hypothetical bankroll, capped at 0.75u and halved for pre-lineup, fatigue, or missing xG.

**Polymarket Memory** scores model and market Brier on the same resolved fixtures with complete midpoint data. It evaluates recorded paper signals at their saved after-fee prices. Closing line value is the last observed pre-kickoff ask minus the entry ask for the same side. The scanner saves the latest valid quote observed between 45 and 2 minutes before kickoff and retains the pre-lineup forecast when a record upgrades to confirmed XI. Missing closing quotes are excluded from CLV.

For baseline evaluation, [Penaltyblog](https://github.com/martineastwood/penaltyblog) provides a reproducible Dixon–Coles implementation. [The Open Model](https://theopenmodel.com/record/) publishes dated forecasts and a comparison with bookmaker closing prices. Its reported closing-price benchmark outscored the model on the same 249 matches. [The odds-fetcher repository](https://github.com/kevbowl/odds-fetcher) illustrates timestamped snapshots that join bookmaker and Polymarket data. Use prices from the same decision time to benchmark forecasts prospectively and reserve closing prices for CLV and retrospective evaluation.

Market discovery follows the soccer tag and the [Gamma keyset documentation](https://docs.polymarket.com/api-reference/markets/list-markets-keyset-pagination). The [Polymarket Agents repository](https://github.com/Polymarket/agents/blob/main/agents/polymarket/gamma.py) provides reference examples for nested event and market payloads.
