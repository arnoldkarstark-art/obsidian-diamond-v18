# EngineBola soccer reports in Dawn

The dedicated Polymarket scanner runs twice an hour. It starts with upcoming Polymarket soccer matches, verifies each fixture against Engine Bola's data, and runs the Standard model using the learned weights and history from `data/memory.json`. It refreshes predictions closer to kickoff when confirmed lineups may be available.

The [automatic forecast feed](https://raw.githubusercontent.com/arnoldkarstark-art/obsidian-diamond-v18/main/data/polymarket_soccer.json) is used by the website and Dawn. It contains the fixture, score-model probabilities, lineup status, verified contract IDs, and YES ask snapshots. When complete ESPN or API-Football 1X2 odds are available, the feed includes their devigged probabilities as `bookmaker_1x2`. The bookmaker-anchored flag indicates when the model used sportsbook odds.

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

**Live Trading** reads soccer positions and recent trades for a public Polymarket profile address. It remembers the last address in the current browser and Clear removes it. When the event and contract outcome match a fresh forecast, the fair probability is shown next to the market mark. A confirmed-lineup position shows HOLD when the model values it above the mark, or TAKE PROFIT when the mark exceeds the model. This is a valuation signal. The table displays position P&L independently.

Select **Polymarket** next to the Engine Bola title. **Soccer Matches** shows verified forecasts up to 48 hours ahead. Cards compare the calibrated Standard probabilities with live or cached quotes. NO on the away, home, or draw contract represents 1X, X2, or 12 for a normal 1X2 settlement. Browser NO prices are indicative complements of the YES bid. Dawn reads the actual NO order book.

**Analisa** opens the full match detail inside Polymarket mode. Upcoming cards refresh their contract quotes and Standard analysis. The drawer compares model, midpoint, and sportsbook probabilities and shows the taker ask including fees alongside a zero-fee maker target when supported by the fee schedule and tick. Maker targets require the order to rest and fill. The optional Totals and BTTS section covers regulation-time O/U 2.5, O/U 3.5, and Both Teams to Score. The scanner also accepts a Polymarket “More Markets” listing when its game ID, league series, kickoff, and ordered teams all agree with the verified fixture. The board flags Totals or BTTS edges of at least 5 pp after fees. Paper selection uses the 1X2 contracts and their NO sides.

Cross-market confirmation appears when the sportsbook probability beats the fee-adjusted ask, or when the model and sportsbook probability are both above the midpoint and within 3 pp of each other. If a home or away favorite has a midpoint of at least 72¢, at least $50,000 of market liquidity, and sportsbook agreement within 6 pp, the model needs to be less than 12 pp below the midpoint to avoid a divergence caution. Opposing YES and NO sides are watchlist-only when the caution applies, and both Python tools exclude them from paper entries.

For the hosted paper account, fatigue halves the per-fixture cost cap. A team-specific injury shock blocks YES on that team and NO on its opponent. The draw and NO on the draw can still qualify. Legacy global injury flags with unknown team attribution block both directional exposures until a new scan supplies the team flags.

The thin-data adjustment blends 30% of the normalized Polymarket midpoint probabilities into the signal forecast. A missing or crossed midpoint blocks that adjustment and its paper signal. Standard's balanced-match, drift, and home-fortress vetoes block the affected sides. Confirmed lineups, xG coverage, confidence, and the 80¢ all-in ceiling determine Tier A eligibility. Displayed sizes use quarter Kelly with 1u equal to 1% of a hypothetical bankroll, capped at 0.75u and halved for pre-lineup, fatigue, or missing xG.

**Polymarket Memory** scores model and market Brier on the same resolved fixtures with complete midpoint data. It evaluates recorded paper signals at their saved after-fee prices. Closing line value is the last observed pre-kickoff ask minus the entry ask for the same side. The scanner saves the latest valid quote observed between 45 and 2 minutes before kickoff and retains the pre-lineup forecast when a record upgrades to confirmed XI. Missing closing quotes are excluded from CLV. Historical records keep compact forecasts and saved quotes, while the upcoming feed keeps the full analysis and Standard filters.

For baseline evaluation, [Penaltyblog](https://github.com/martineastwood/penaltyblog) provides a reproducible Dixon–Coles implementation. [The Open Model](https://theopenmodel.com/record/) publishes dated forecasts and a comparison with bookmaker closing prices. Its reported closing-price benchmark outscored the model on the same 249 matches. [The odds-fetcher repository](https://github.com/kevbowl/odds-fetcher) illustrates timestamped snapshots that join bookmaker and Polymarket data. Use prices from the same decision time to benchmark forecasts prospectively and reserve closing prices for CLV and retrospective evaluation.

Market discovery follows the soccer tag and the [Gamma keyset documentation](https://docs.polymarket.com/api-reference/markets/list-markets-keyset-pagination). The [Polymarket Agents repository](https://github.com/Polymarket/agents/blob/main/agents/polymarket/gamma.py) provides reference examples for nested event and market payloads.

### Paper Copy RN1

The **US$10 per fill** trial simulates a fixed stake per publicly visible RN1 buy in a verified soccer match, including pre-kickoff and in-play fills. It starts with the latest 24 hours and keeps up to seven UTC dates. Public data exposes executions. An unfilled quote is outside this sample. The trial holds each simulated buy through the market's official settlement and reports both the fill count and independent fixture count.

The price replay applies $10 at RN1's observed fill price before fees. A recent fill can also produce a simulated $10 copy using the available asks, depth, minimum order and estimated taker fees at detection. Orders in the same scan share the observed depth, and replay-only history has no reconstructed copy price. The table compares identical matched fills when reporting copy ROI against RN1-price ROI. Fixed stakes and settlement exits can produce a result very different from the wallet's actual P&L. The trial groups results by market type, kickoff phase, price band and league.

The paper-copy tab follows the public RN1 wallet with an independent $10 simulated balance. The GitHub job is scheduled every five minutes and can start late. It reads fills up to eight minutes old and checks the exact outcome token against a regulation-time soccer market before kickoff. Eligible contracts include 1X2 YES/NO, O/U 2.5 and 3.5, and BTTS. Only one observation per fixture is counted, even when RN1 fills multiple orders or trades several contracts on the same game. All simulated exits use official settlement.

The ledger learns from prospective fillable observations at the prices available to the follower, including taker fees and market minimums. It groups observations by contract type and RN1's price band. The last 20 settled observations in each group are reserved for validation. At least 40 earlier observations must already have settled when that validation period starts. Both samples need positive simulated ROI and a conservative win-rate lower bound of at least 60%. Each new paper trade needs at least 3 percentage points of edge relative to the lower of those bounds and an all-in price at or below 80¢. The system collects evidence while a group is warming up and uses only results published before the new decision.

Orders use the verified minimum share size, an ask no more than 1¢ above RN1's fill for every share, a spread at or below 6¢, and a maximum cost of 32% of paper equity. At most one position is open. The tab shows skipped observations, simulated fills and P&L in a separate history. To run a local check with a separate ledger:

~~~bash
python3 -B scripts/dawn_soccer_rn1.py --ledger /tmp/rn1-paper.json
~~~
