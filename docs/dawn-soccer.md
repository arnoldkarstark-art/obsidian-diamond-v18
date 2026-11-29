# EngineBola soccer reports in Dawn

The existing daily and confirmed-lineup jobs publish [the soccer forecast feed](https://enginebola.web.id/data/dawn_soccer.json) from their EngineBola analyses. The feed will appear after the first updated job run and GitHub Pages deployment.

The feed contains the fixture ID, teams, league, UTC kickoff, forecast time, lineup status, and full-time home, draw, and away probabilities. It uses the model's existing score-distribution probabilities, normalized for rounding. The bookmaker-anchored flag indicates when the underlying score model used sportsbook prices.

## Run a report

Open Ubuntu in WSL and run this from the EngineBola repository after the feed is published.

~~~bash
dawn strategy launch scripts/dawn_soccer_report.py --name enginebola-soccer --budget 10
dawn strategy logs enginebola-soccer --tail 100
~~~

Use a distinct run name if you want to keep multiple reports. You can also print the report directly.

~~~bash
python3 scripts/dawn_soccer_report.py
~~~

The script is a one-pass report with read-only requests to EngineBola and Polymarket. It estimates a fill of 10 shares per outcome using current asks and available fee metadata. Each gap is the model probability minus the estimated all-in cost per share, in percentage points.

The report matches the league, ordered teams, and kickoff, then looks for three open regulation-time moneyline contracts. Ambiguous fixtures, engine vetoes, and unavailable contracts or quotes appear as skips. Forecasts older than 24 hours are omitted. Club and league names that differ across providers can require aliases in the reader.

## Polymarket mode on Engine Bola

Select **Polymarket** next to the Engine Bola title. The **Soccer Matches** view reads the public Polymarket Gamma API and shows upcoming matches with all three open regulation-time result contracts. Each card shows the indicative YES asks before fees. Engine Bola probabilities appear for verified fixtures with a recent forecast. **Analyze match** runs the same model on demand when those probabilities are missing.

**Polymarket Memory** shows scheduled forecasts from `data/polymarket_memory.json` and snapshots saved in the current browser. The existing daily and confirmed-lineup jobs publish and settle the shared records. **Refresh results** checks settlement for both sources. Polymarket analysis and snapshots use a separate ledger, with the existing Engine Bola model providing the probabilities.

Market discovery follows the soccer tag and the [Gamma keyset documentation](https://docs.polymarket.com/api-reference/markets/list-markets-keyset-pagination). The [Polymarket Agents repository](https://github.com/Polymarket/agents/blob/main/agents/polymarket/gamma.py) provides reference examples for nested event and market payloads.
