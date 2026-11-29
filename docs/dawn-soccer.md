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
