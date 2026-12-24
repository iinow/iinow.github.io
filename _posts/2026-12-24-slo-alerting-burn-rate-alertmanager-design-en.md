---
layout: post
title: "SLO & Alerting in Production — Error Budget, Multi-Burn-Rate, Prometheus 3.17, and Alertmanager"
summary: "SLO alerting: error budgets, multi-window multi-burn-rate rules, Prometheus 3.17 rules, Sloth v0.16.0, and Alertmanager 0.35.1 routing and inhibition."
image: /img/og/slo-alerting-burn-rate-alertmanager-design-en.png
image_alt: "SLO & Alerting in Production — Error Budget, Multi-Burn-Rate, Prometheus 3.17, and Alertmanager"
category: Dev
lang: en
ref: slo-alerting-burn-rate-alertmanager-design
permalink: /en/posts/slo-alerting-burn-rate-alertmanager-design/
---

<dl class="facts">
  <div><dt>Prometheus</dt><dd>3.17.0</dd></div>
  <div><dt>Alertmanager</dt><dd>0.35.1</dd></div>
  <div><dt>Fast page</dt><dd>14.4<small>×</small></dd></div>
  <div><dt>Sloth</dt><dd>v0.16.0</dd></div>
</dl>

Alerts should tell you that users are in trouble, not that a machine is busy. Yet many teams page on cause metrics such as 80% CPU, and when an outage hits they sift through dozens of unrelated notifications looking for the cause. SLO-based alerting measures the user experience as a ratio (an SLI), sets a target (an SLO), and wakes someone only when the allowed failure budget (the error budget) is burning faster than usual. The criterion shifts from "how full is the resource" to "at this rate, can we keep the availability we promised?"

As of the fourth week of December 2026, the versions are: Prometheus `3.17.0` (2026-12-10) is the latest stable release, and the one-year LTS line 3.13 is at `3.13.7` (2026-12-09). Alertmanager is `0.35.1` (2026-11-24), and the SLO rule generator Sloth is `v0.16.0` (2026-04-04). Prometheus 3.17.0 strips the reserved schema labels `__type__` and `__unit__` from alert labels and the `ALERTS` series (#20407) and adds a `metadata` block to recording rules (#20243). Alertmanager 0.35.1 raises the HTTP server idle timeout from 90s to 6m so it outlasts Prometheus's 5m client idle timeout (#5744), and 0.35.0 promoted `--auto-gomemlimit` to a standalone flag (#5464).

This post is written against **Prometheus 3.17.0 / LTS 3.13.7, Alertmanager 0.35.1, and Sloth v0.16.0**, and lays out six areas of design to settle before putting SLO alerting into production.

1. Why symptom-based alerting and SLOs — cause metrics and alert fatigue, the definitions of SLI, SLO, and error budget
2. Multi-window multi-burn-rate — the burn-rate formula, the four windows, budgets for 99.9%, 99.95%, and 99.99%, low-traffic traps
3. Prometheus 3.17 recording and alerting rules — `level:metric:operations`, label mismatch and zero denominators, 3.17's label cleanup
4. Sloth v0.16.0 and OpenSLO — generating rules from a spec, the rules it produces, Kubernetes transformer plugins
5. Alertmanager 0.35.1 — the routing tree, grouping timers, inhibition and the `equal` trap, mute intervals, 0.35.x changes
6. On-call operations and a checklist — Watchdog, runbook and dashboard annotations, alert-fatigue reviews, a 12-item checklist

## 1. Why symptom-based alerting and SLOs

### 1.1 The trap of cause-based alerting

A rule such as "page when node CPU exceeds 80%" is easy to write and looks convincing, but it is wrong in both directions. CPU can sit at 80% while requests are served without added latency (it is just a busy traffic day), and response latency can be ten times normal while CPU sits at 40% (database locks, a slow dependency, an exhausted thread pool). A cause metric says "the system is busy"; it does not say "users are hurting."

The bigger cost is alert fatigue. When pages repeat with nothing to act on, the on-call engineer starts ignoring them or silences the sound, and reacts slowly when a real outage arrives at 3 a.m. A page should be urgent, actionable, and tied to real user impact. Cause metrics should not be deleted, only given their proper role: **symptoms go to alerts, causes go to dashboards, logs, and traces**. For metric and log structure, see [Structured Logging and Metrics Design](/en/posts/structured-logging-and-metrics-design/); for request-level root-cause tracing, see [OpenTelemetry Distributed Tracing Design](/en/posts/opentelemetry-distributed-tracing-design/).

### 1.2 SLI, SLO, error budget, SLA

| Term | Meaning | Example |
|---|---|---|
| SLI | A quality signal measured as a ratio of what users experience | Share of HTTP requests in the last 5 minutes that did not return 5xx |
| SLO | A target and a measurement period for an SLI | 99.9% over a rolling 30 days |
| Error budget | 1 − SLO: the failure allowed over the period | 0.1% = 43 minutes 12 seconds per 30 days |
| SLA | A customer contract with consequences | Monthly availability 99.5%, service credits below that |

An SLA is a promise to customers; an SLO is an internal operating target. SLOs are normally stricter than SLAs. If both are 99.5%, the moment you exhaust the budget is also the moment you breach the contract, leaving no room to react. Setting the SLO at 99.9% gives you warning while the budget approaches empty, well before 99.5%.

The error budget is not "failure we are allowed to have" so much as **budget available for change and experiments**. While budget remains, ship features. When it runs out, focus on reliability work. Without that operating rule (an error budget policy), an SLO is just a number on a dashboard.

### 1.3 Good SLIs and bad SLIs

SLIs are always **ratios**: the numerator counts events that were good for the user (or bad), and the denominator counts valid events in the window.

| SLI type | Good event | Valid event |
|---|---|---|
| Availability | HTTP response whose `status` is not 5xx | Every HTTP response not excluded by policy |
| Latency | HTTP response completed within 300ms | Every HTTP response |
| Freshness | Sample whose last sync is within 5 minutes | Snapshot sample collected every minute |

Never use an average for a latency SLI ("average response time 250ms"): an average hides the slow tail. Use a ratio against a threshold users would call good, like "share of requests finished within 300ms". Whether 4xx counts as an error, and whether 429 (rate limiting) counts as one, is a policy decision. Sloth's documentation example, for instance, treats 5xx and 429 together as errors. When you exclude client mistakes, apply the same rule to numerator and denominator so the ratio is not distorted.

Decide where you measure, too. Measuring at the load balancer or API gateway reflects what customers actually get; measuring inside the application helps debugging. If the numbers differ, put both on the dashboard, but **alert on the customer view** (the SLO). You do not need many SLIs at first: availability and latency are enough to start, and you add more as the service's character calls for it. Fewer SLIs make alerts easier to interpret.

### 1.4 The shape of symptom-based alerting

SLO alerting usually has three tiers.

- **Page**: the budget is burning fast enough that someone must wake up and act now.
- **Ticket**: the budget is draining steadily over days. It can wait for the next business day.
- **Watchdog**: a heartbeat proving the alert pipeline itself is alive. If the heartbeat stops, Prometheus or Alertmanager is broken.

```mermaid
flowchart TB
  A["User request<br/>5xx · latency"] --> B["SLI source metric<br/>http_requests_total"]
  B --> C["Recording rule<br/>slo:sli_error:ratio_rate5m"]
  C --> D["Burn-rate alert rules<br/>Prometheus 3.17"]
  D -->|"ALERTS series"| E["Alertmanager 0.35.1<br/>routing · grouping<br/>inhibition · mute"]
  E -->|"page"| F["On-call page<br/>PagerDuty · phone"]
  E -->|"ticket"| G["Slack · issue tracker<br/>next business day"]
  E -->|"Watchdog"| H["External dead man's switch"]
  I["Cause metrics<br/>CPU · memory · queue depth"] -.-> J["Dashboards · traces<br/>root-cause diagnosis"]
  B -.-> J
```

Prometheus records the SLI ratio and decides only whether the burn rate crossed a threshold. Alertmanager decides who receives it, how alerts are grouped, when, and which are inhibited. Keeping the two responsibilities apart means changing an SLO threshold never touches Alertmanager routing.

## 2. Multi-Window Multi-Burn-Rate (MWMBR)

### 2.1 The traps of a single window and `for`

Google's SRE Workbook chapter "Alerting on SLOs" revises the alerting rule several times to show the limits of a single window.

1. **A short-window error-rate threshold** (error rate above the 0.1% SLO threshold over a 10-minute window): detection is fast (0.6 seconds for a total outage), but a 0.1% error rate for 10 minutes fires an alert that consumed 0.02% of the monthly budget. Such an alert could fire 144 times a day and you would still meet the SLO; precision is low.
2. **A larger window** (5% of the 30-day budget as a 36-hour window): precision improves, but reset takes 36 hours. A 100% outage fires after 2 minutes and keeps firing for 36 hours after the problem ends. Long windows are also expensive in memory and I/O.
3. **A duration via `for`** (1-minute window with `for: 1h`): a 100% outage now alerts after an hour, the same detection time as a 0.2% outage, and that hour consumed 140% of the 30-day budget. If the metric returns within SLO for even a moment the timer resets, so a service with 100% error spikes for 5 minutes every 10 minutes (35% of the budget) never fires. The workbook recommends against using durations in SLO alerting criteria.
4. **Burn rate**: expressing errors as how fast the budget is burning relative to the SLO keeps the window short while anchoring the alert to how much budget is at stake.

### 2.2 The burn-rate formula

Burn rate is the observed error ratio divided by the allowed error ratio.

- `burn rate = observed error ratio ÷ (1 − SLO)`
- For a 99.9% SLO (allowed error ratio 0.1%), a steady 0.1% error rate is a burn rate of 1: it uses the budget exactly by the end of the 30-day window.
- At burn rate N, the budget runs out in `30 days ÷ N`.
- The share of budget consumed by the time an alert fires is `burn rate × window length ÷ SLO period`. So once you pick the window, the burn-rate threshold follows directly from how much budget consumption you are willing to tolerate.

| Burn rate | Error rate at 99.9% SLO | Time to exhaustion | Use |
|---|---|---|---|
| 1× | 0.1% | 30 days | Exactly uses the whole 30-day window |
| 3× | 0.3% | 10 days | Fast ticket threshold |
| 6× | 0.6% | 5 days | Slow page threshold |
| 14.4× | 1.44% | about 50 hours | Fast page threshold |
| 100× | 10% | 7.2 hours | |
| 1000× | 100% | about 43 minutes | Complete outage |

For example, a 14.4× burn for one hour spends 2% of a 30-day budget (14.4 hours ÷ 720 hours); 6× for six hours spends 5%, and 1× for three days spends 10%. Those three quantities are the basis for splitting alerts into "fast or slow, short window or long window."

### 2.3 Error budgets for 99.9%, 99.95%, and 99.99%

Over 30 days (43,200 minutes):

| SLO | Allowed error ratio | 30-day error budget | Failures allowed per 1M requests | Error rate at 1× burn |
|---|---|---|---|---|
| 99.9% | 0.1% | 43m 12s | 1,000 | 0.1% |
| 99.95% | 0.05% | 21m 36s | 500 | 0.05% |
| 99.99% | 0.01% | 4m 19s | 100 | 0.01% |

Each additional nine divides the budget by ten. At 99.99% (four nines) you have a little over four minutes a month, so a single restart during a deployment can eat a large part of it. Burn-rate thresholds scale with the allowed error ratio too: the same 14.4× fires at a 1.44% error rate for 99.9%, but at 0.144% for 99.99%. In a rule like `14.4 * 0.001`, the `0.001` must always be replaced by that SLO's own `1 − SLO`.

### 2.4 Four windows — long and short

Table 5-8 of the SRE Workbook recommends three starting rows (fast page 1h/5m/14.4×/2%, slow page 6h/30m/6×/5%, slow ticket 3d/6h/1×/10%), and the example expression in the same section together with Sloth's built-in 30-day windows add the fast ticket row (1d/2h/3×/10%). In practice, start from these four windows and tune to the service.

| Severity | Long window | Short window | Burn rate | Budget spent when firing | Threshold error rate at 99.9% |
|---|---|---|---|---|---|
| Page — fast | 1h | 5m | 14.4× | 2% | 1.44% |
| Page — slow | 6h | 30m | 6× | 5% | 0.6% |
| Ticket — fast | 1d | 2h | 3× | 10% | 0.3% |
| Ticket — slow | 3d | 6h | 1× | 10% | 0.1% |

The workbook's guideline is to make the short window 1/12 of the long window (5m/1h, 30m/6h, 2h/1d, 6h/3d). The condition is **over the threshold on the long window and still over it on the short window now**. The long window asks "is enough budget at risk?", the short window asks "is it still burning right now?" When errors stop, the short window drops below the threshold first, so the alert clears quickly. In the workbook's example (15% errors for 10 minutes at a 99.9% SLO), the multi-window alert fires at 5 minutes and clears 5 minutes after errors stop (at 15 minutes), whereas a single 1-hour window fires at the same 5 minutes but stays firing until 60 minutes after errors stop (at 70 minutes).

```mermaid
flowchart TB
  subgraph S1["Single window · 1h error rate at 14.4×"]
    direction TB
    A0["0 min · 15% errors start"] --> A1["5 min · 1h average over threshold → firing"]
    A1 --> A2["10 min · errors stop"]
    A2 --> A3["70 min · 1h average drops<br/>alert resolved"]
  end
  subgraph S2["Multi-window · 1h long + 5m short"]
    direction TB
    B0["0 min · 15% errors start"] --> B1["5 min · both 1h and 5m over threshold → firing"]
    B1 --> B2["10 min · errors stop"]
    B2 --> B3["15 min · 5m average drops<br/>alert resolved"]
  end
```

One more thing to remember: spending 10% of the budget also satisfies the 5% and 2% conditions. The workbook warns that several alerts can fire at once. Merge fast and slow conditions of the same severity into one rule with `or` (as in section 3.3), and handle overlap between severities with Alertmanager grouping or inhibition.

### 2.5 The low-traffic trap

A ratio SLI becomes volatile when the denominator is small. In the workbook's example, a service that receives 10 requests an hour sees a 10% hourly error rate from a single failed request. At a 99.9% SLO that one failure consumes 13.9% of the 30-day budget and immediately meets the page threshold; the service is allowed only seven failures a month. One ephemeral, low-value failure would wake someone at night.

For low-traffic services, combine the following.

- **Minimum traffic guard**: add a denominator floor such as `and sum(rate(http_requests_total{service="..."}[5m])) > 1` so the rule does not page when traffic is nearly zero. Then Watchdog or synthetic monitoring must cover outages below the floor.
- **Aggregate and widen**: sum across endpoints or instances to enlarge the denominator, or use longer windows, accepting a slower reset.
- **Lower the severity**: if one failure consumes a large share of the budget, send a ticket or email instead of a page, and add a separate availability SLI from a synthetic probe (periodic external calls).
- **Handle no data**: with zero requests, `rate()` returns nothing and `0/0` is NaN, so the alert does not fire. "No alert" does not mean "healthy": handle missing data with Watchdog and separate rules such as `absent_over_time()`.

To pick thresholds for low-traffic services, it helps to confirm latency distributions and SLI limits with a load test first; [Load Testing with k6 and Gatling](/en/posts/load-testing-k6-gatling-design/) continues on using SLOs as test criteria.

## 3. Prometheus 3.17 recording and alerting rules

### 3.1 Recording rule names and ratio aggregation

Prometheus's official best practice names recording rules `level:metric:operations`. `level` is the aggregation level (the labels left on the result), `metric` is the original metric name (drop `_total` when applying `rate()` or `irate()` to a counter), and `operations` lists operations newest first. For ratios, join numerator and denominator with `_per_` and call the operation `ratio`, as in `job:request_failures_per_requests:ratio_rate5m`.

Three rules matter most.

- **Aggregate numerator and denominator separately, then divide.** Never average a ratio or average an average.
- **Use the same `by (...)` labels on both sides**, or the division will not match.
- **Spell out excluded labels with `without (...)`**, keeping useful labels such as `job` and dropping `instance` and `path`.

The example below records the `payments-api` availability SLI for two of the eight windows. Each window shares the metric name and is told apart by its `window` label. (A full spec records 5m, 30m, 1h, 2h, 6h, 1d, 3d, and 30d; only two are shown here.)

```yaml
groups:
  - name: slo-payments-api
    interval: 30s
    rules:
      - record: slo:sli_error:ratio_rate5m
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[5m]))
        labels:
          window: 5m
      - record: slo:sli_error:ratio_rate1h
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[1h]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[1h]))
        labels:
          window: 1h
```

### 3.2 Common traps

- **`sum by` label mismatch**: a numerator aggregated with `sum by (service, status)` and a denominator aggregated with `sum without (instance)` have different label sets, so the division returns an empty vector. This is the most dangerous mistake because the alert silently never fires. Use the same `by (service)` on both sides, or align labels with `ignoring`/`on`, and verify with `promtool test rules` that the result vector is not empty.
- **Zero denominator**: `0/0` is NaN, so a comparison like `> 0.0144` is false and nothing fires. Conversely, a non-zero numerator over a zero denominator gives `+Inf` and fires. Treat idle periods and the empty gap right after a scrape when `rate()` has fewer than two samples as separate cases.
- **Window and scrape interval**: `[5m]` holds 20 samples at a 15-second scrape and 5 at a 60-second scrape. You need at least two, and if the scrape interval is longer than the window, `rate()` is empty. A window of at least four times the scrape interval is safe.
- **Window label and `and` matching**: if each window carries a `window` label, combining a short and a long window with `and` fails because the label sets differ. Strip that label in the alert expression with `max(...) without (window)`. Sloth uses the `sloth_window` label for exactly this purpose.
- **Skipped evaluations**: if a rule group has not finished evaluating when the next evaluation is due, the next one is skipped and `rule_group_iterations_missed_total` rises. Do not pile long-window rules into one group; split groups by interval and rule count.

### 3.3 Alerting rule YAML

Translating the four windows from section 2.4 into expressions gives the rules below. The page rule merges fast (1h/5m, 14.4×) and slow (6h/30m, 6×) into one rule with `or` so each service emits a single page alert, and `0.001` is the allowed error ratio for a 99.9% SLO.

```yaml
groups:
  - name: slo-payments-api-alerts
    rules:
      - alert: PaymentsApiErrorBudgetBurnPage
        expr: |
          (
            max(slo:sli_error:ratio_rate1h{service="payments-api"} > (14.4 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate5m{service="payments-api"} > (14.4 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (6 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate30m{service="payments-api"} > (6 * 0.001)) without (window)
          )
        labels:
          severity: page
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is burning its error budget fast"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
      - alert: PaymentsApiErrorBudgetBurnTicket
        expr: |
          (
            max(slo:sli_error:ratio_rate3d{service="payments-api"} > (1 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (1 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate1d{service="payments-api"} > (3 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate2h{service="payments-api"} > (3 * 0.001)) without (window)
          )
        labels:
          severity: ticket
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is slowly burning its error budget"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
```

Check rule syntax with `promtool check rules rules.yml` and test firing and non-firing against input series with `promtool test rules test.yml`. A regression test such as "does not fire for a brief error spike that disappears" in CI keeps window and threshold changes safe.

### 3.4 `for`, `keep_firing_for`, group `limit`, `query_offset`

- **`for`**: burn-rate alerts already express persistence with long-short windows and `and`, so they usually omit `for`. As section 2.1 showed, `for` delays detection regardless of how severe the outage is.
- **`keep_firing_for`**: keeps an alert firing for a set time after its condition has cleared. It is useful against flapping or false resolution caused by missing data, but it delays recovery, and the short window already gives fast resolution for burn-rate alerts, so use it only when truly needed.
- **Group `limit`**: an upper bound on alerts and series a rule group may produce (0 means unlimited). When exceeded, all series produced by the rule and all its alerts are discarded and the event is recorded as an evaluation error. Putting it on an expression with high label cardinality can make alerts vanish entirely, so use it carefully.
- **`query_offset`**: shifts rule evaluation back in time by a set duration. It reduces empty results where metrics arrive later than the evaluation time, such as in a Prometheus that receives remote-write traffic.

### 3.5 What changed in Prometheus 3.17.0 and LTS 3.13.7

| Change | PR | Operational impact |
|---|---|---|
| Reserved `__type__` and `__unit__` schema labels stripped from `Alert.Labels`, `ALERTS`, and `ALERTS_FOR_STATE` | #20407 | Even if set explicitly in an alerting rule or group `labels`, they are removed. If you routed or templated on them, switch to another label |
| Recording rule `metadata` block (`help`, `type`, `unit`) | #20243 | Attaches metadata to recorded series. With `--enable-feature=auto-recording-metadata` (#20274), type and unit are deduced automatically; requires `metadata-wal-records` or `type-and-unit-labels` |
| `metadata-default-time-range` feature flag | #20308 | Series, label, and search API endpoints apply a default time range when start or end is omitted and return a warning |
| OTLP `otlp-deltatocumulative` deprecated in favor of `otlp-native-delta-ingestion` | #19950 | Rename the flag if you use OTLP delta ingestion |
| `__meta_kubernetes_service_loadbalancer_ip` deprecated in favor of `__meta_kubernetes_service_loadbalancer_ips` | #20411 | 3.17.0 populates the old label only from `spec.loadBalancerIP` again; removal planned for 4.0 |
| `metadata-relabeling` flag allows relabeling `__type__`, `__unit__`, `__help__` | #20101 | Behavior changes if you already used these names as temporary labels in `metric_relabel_configs`. Static `replacement` values for `__type__` are validated against known OpenMetrics types |
| Security: Go 1.26.10 (CVE-2026-111943), `golang.org/x/net` v0.62.0, open redirect fix in the `/graph` compatibility redirect | #20156 #20211 #20055 | Upgrade to 3.17.0, or take the patches on LTS 3.13.7 |

The LTS policy works like this: Prometheus 3.13, released 2026-07-01, is supported until 2027-07-31 and receives only selected fixes — high-severity issues (CVSS 7.0 or higher) and toolchain updates. 3.13.7 (2026-12-09) sets `--platform` on per-architecture container image builds (#19437). Choose 3.17.0 if you need the latest features (3.17's `metadata` block, label cleanup), or 3.13.7 for minimal change, remembering that new features only arrive on the 3.17 line. For metric gaps and alert resolution during pod restarts, see [Kubernetes Probes and Resources](/en/posts/k8s-probes-and-resources-design/) and [Graceful Shutdown Design](/en/posts/graceful-shutdown-design/).

## 4. Sloth v0.16.0 and OpenSLO — SLO as code

### 4.1 The maintenance cost of hand-written rules

One SLO needs eight window recording rules, seven meta recording rules, and two alerting rules (page and ticket). Ten services mean roughly 170 rules. People forget a window, leave one service's `0.001` as `0.0001`, or drop `sloth_window`. Sloth is a generator that deterministically rebuilds this set of rules from a YAML SLO spec. It follows Google SRE's multi-window multi-burn-rate method by default and lets you reuse SLI and SLO plugins for calculation logic.

### 4.2 A Sloth spec and what it generates

A minimal `prometheus/v1` spec looks like this. In a real spec, the window length in `error_query` and `total_query` is a template variable that Sloth substitutes for each window, producing recording rules for 5m, 30m, 1h, 2h, 6h, 1d, 3d, and 30d at once. The example below writes `[5m]` for readability.

```yaml
version: "prometheus/v1"
service: "payments-api"
labels:
  team: "payments"
slos:
  - name: "availability"
    objective: 99.9
    description: "Successful HTTP responses for payments-api."
    sli:
      events:
        error_query: sum(rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
        total_query: sum(rate(http_requests_total{service="payments-api"}[5m]))
    alerting:
      name: PaymentsApiAvailabilityBurn
      page_alert:
        labels:
          severity: page
      ticket_alert:
        labels:
          severity: ticket
```

```bash
sloth generate -i payments-slo.yml -o payments-slo-rules.yml
sloth validate --input ./slos
```

The output consists of the rule groups `sloth-slo-sli-recordings-<service>-<slo>`, `sloth-slo-meta-recordings-...`, and `sloth-slo-alerts-...`.

- **SLI recording rules**: from `slo:sli_error:ratio_rate5m` through `slo:sli_error:ratio_rate30d` (`4w` for a 28-day SLO), labelled with `sloth_id`, `sloth_service`, `sloth_slo`, and `sloth_window`.
- **Meta recording rules**: seven rules such as `slo:objective:ratio`, `slo:error_budget:ratio`, `slo:current_burn_rate:ratio`, `slo:period_burn_rate:ratio`, `slo:period_error_budget_remaining:ratio`, and `sloth_slo_info`.
- **Alerting rules**: two rules, page and ticket, named after `alerting.name`. Both share the same `alertname` and are distinguished by `sloth_severity` (`page` or `ticket`). The page rule ORs the fast pair (short and long) and the slow pair, and each pair ANDs both windows after `max(...) without (sloth_window)`.

The built-in windows for a 30-day SLO are fast page 2%, 5m/1h; slow page 5%, 30m/6h; fast ticket 10%, 2h/1d; and slow ticket 10%, 6h/3d. A 28-day set is built in as well. Even with the same budget percentages, a shorter period changes the burn factors — for 28 days, `0.02 × 28 days ÷ 1h = 13.44` and `0.10 × 28 days ÷ 1d = 2.8`, so the 30-day 14.4, 6, 3, 1 become 13.44, 5.6, 2.8, 0.93. Not having to hand-edit windows and factors when the SLO period changes is the generator's advantage.

### 4.3 Kubernetes mode and K8s transformer plugins

On Kubernetes, the same spec is written as the `apiVersion: sloth.slok.dev/v1`, `kind: PrometheusServiceLevel` custom resource, and the Sloth controller turns it into a Prometheus Operator `PrometheusRule`. v0.16.0 adds **K8s transformer plugins**. The default plugin `sloth.dev/k8stransform/prom-operator-prometheus-rule/v1` produces a PrometheusRule; choosing another output with `--k8s-transform-plugin-id` and `--plugins-path` lets you produce ConfigMaps, VictoriaMetrics `VMRule` resources, Google Managed Prometheus rules, or multiple custom resources.

Note that the controller's reconciliation is **additive**: on every pass it creates or updates the objects a plugin returns but never deletes objects from earlier passes. If a plugin's output changes name or count, stale objects can remain. Where a GitOps tool such as Argo CD or Flux must own pruning, run Sloth in CLI generation mode and let GitOps own the generated YAML.

### 4.4 OpenSLO v1alpha, validation, and UI

Sloth also reads OpenSLO `v1alpha` specs, with clear limits: the SLO period is restricted to 30 days, only ratio objective metrics are supported, and only Prometheus/PromQL query types are accepted; Sloth-specific features (custom labels, detailed alerting settings, SLI plugins, Kubernetes mode) are not available in OpenSLO. Unless you plan to standardize on OpenSLO, the default `prometheus/v1` or Kubernetes spec is the fuller option.

`sloth validate` discovers input directories recursively, runs the same generation process, and discards the result. Since v0.16.0 it also checks for duplicate SLOs (turn off with `--ignore-slo-duplicates`) — useful for fast feedback in CI. v0.16.0 also adds a web UI served by `sloth server`, with service and SLO search, SLO detail with alert state, SLI chart, and budget burn chart. Sloth only generates rules: **Alertmanager routing, inhibition, runbooks, and on-call rotations are still yours to design**, which is chapter 5.

## 5. Alertmanager 0.35.1 — routing, grouping, inhibition, and mute intervals

### 5.1 Role and high availability

Alertmanager deduplicates, groups, routes, silences, and inhibits alerts sent by Prometheus and delivers them to configured receivers (PagerDuty, Slack, email, webhooks, and so on). In a high-availability deployment every instance receives alerts independently, and gossip replicates only **silences and notification state**; active alerts themselves are not replicated. List every Alertmanager instance under Prometheus's `alerting.alertmanagers` so each instance receives the same alerts, and the cluster coordinates so that duplicate alerts produce a single notification.

### 5.2 The routing tree and inheritance

Routing is a tree. The top-level `root` route must have no matchers (it receives every alert), and child routes are checked in order, stopping at the first match. With `continue: true`, matching continues into sibling routes. Use the `matchers` list (`=`, `!=`, `=~`, `!~`) instead of the older `match`/`match_re`.

| Setting | Inheritance to child routes |
|---|---|
| `receiver`, `group_by`, `group_wait`, `group_interval`, `repeat_interval` | Inherited (a child setting overrides) |
| `labels` | **Merged** from parent to child (per key override) |
| `mute_time_intervals`, `active_time_intervals` | **Not inherited**. A child that omits them has none |
| `matchers` | Checked per node; root must be empty |

The fact that `mute_time_intervals` is not inherited is a frequent surprise in production. If you put an overnight mute on a parent route and expect children to be quiet, the children keep firing at night. Put mute intervals on each **leaf route** that should be silenced, and remember that root cannot have `mute_time_intervals` or `active_time_intervals`.

```yaml
route:
  receiver: slack-triage
  group_by: [alertname, service, cluster]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers:
        - severity="page"
      receiver: pagerduty-pages
      group_wait: 10s
      group_interval: 2m
      repeat_interval: 1h
    - matchers:
        - severity="ticket"
      receiver: slack-tickets
      group_by: [service, slo]
      group_interval: 30m
      repeat_interval: 12h
      routes:
        - matchers:
            - service="payments-api"
          receiver: jira-payments
          mute_time_intervals: [off-hours]
    - matchers:
        - alertname="Watchdog"
      receiver: deadmans-switch
      group_wait: 10s
      group_interval: 1m
      repeat_interval: 5m

time_intervals:
  - name: off-hours
    time_intervals:
      - times:
          - start_time: "20:00"
            end_time: "08:00"
        weekdays: ["monday:sunday"]
        location: Asia/Seoul
```

A single `group_by` value of `'...'` disables aggregation entirely and passes alerts through one by one; use it only with very low alert volume or when an upstream system does its own grouping. `time_intervals` are interpreted in **UTC** when `location` is omitted, so specify `location: Asia/Seoul` for Korean nighttime mutes. Time ranges include the start and exclude the end; weekday ranges include both ends. Since 0.35.0, weekday ranges may wrap around the week, such as `friday:monday`.

```mermaid
flowchart TD
  R["root route<br/>group_by: alertname, service, cluster<br/>group_wait 30s · group_interval 5m · repeat_interval 4h"]
  R -->|"severity=page"| P["pagerduty-pages receiver<br/>group_wait 10s<br/>repeat_interval 1h"]
  R -->|"severity=ticket"| T["slack-tickets receiver<br/>group_by: service, slo<br/>repeat_interval 12h"]
  T -->|"service=payments-api"| TJ["jira-payments receiver<br/>mute_time_intervals<br/>off-hours"]
  R -->|"alertname=Watchdog"| W["deadmans-switch receiver<br/>group_interval 1m · repeat_interval 5m"]
  R -->|"anything else"| D["slack-triage default receiver"]
```

### 5.3 Grouping timers: `group_wait`, `group_interval`, `repeat_interval`

The defaults are `group_wait: 30s`, `group_interval: 5m`, and `repeat_interval: 4h`.

- **`group_wait` (30s)**: gives alerts from other rule groups, other Prometheus servers, or an inhibiting source time to arrive before the first notification for a new group is sent. An alert that resolves during the wait is not sent. Shorter means faster first alerts, but alerts that should have been inhibited may go out first. Page routes often use something like 10s.
- **`group_interval` (5m)**: a recurring timer that starts once `group_wait` has elapsed. On each tick, Alertmanager sends a notification if any new alerts fired or any firing alerts resolved since the last tick; otherwise it checks whether `repeat_interval` has elapsed. This value is also the **context timeout for the notification pipeline**: if sending takes longer than `group_interval`, the notification is canceled. Too short a value breaks notifications to slow receivers such as a sluggish webhook.
- **`repeat_interval` (4h)**: how long before the same notification is repeated. Because it is checked after each `group_interval`, make it a multiple of `group_interval`; otherwise it is rounded up to the next multiple. If it is longer than `--data.retention`, the notification repeats at the end of the retention period instead.

Set page routes to a short `repeat_interval` (around an hour) and ticket routes to 12–24 hours. `group_by` is the key to preventing alert storms: when a cluster fails, grouping per-instance alerts by `[alertname, service, cluster]` delivers one notification that still lists the affected instances.

### 5.4 Inhibition and the `equal` label trap

Inhibition suppresses notifications for a set of target alerts while an alert matching another set (the source) exists. For example, while `ClusterDown` fires, other page and ticket alerts in the same cluster are not sent.

```yaml
inhibit_rules:
  - name: cluster-down
    source_matchers:
      - alertname="ClusterDown"
    target_matchers:
      - severity=~"page|ticket"
    equal: [cluster]
  - name: node-down
    source_matchers:
      - alertname="NodeDown"
    target_matchers:
      - alertname=~"Pod.*"
    equal: [cluster, node]
```

```mermaid
flowchart TB
  S1["source · ClusterDown<br/>cluster=prod-a"] -->|"equal: cluster"| T1["target · other page and ticket<br/>alerts in the same cluster"]
  S2["source · NodeDown<br/>cluster=prod-a<br/>node=ip-10-0-1-7"] -->|"equal: cluster, node"| T2["target · Pod alerts<br/>on that node"]
```

Know exactly what `equal` means to avoid unwanted inhibition.

- **A missing label equals an empty string.** If every label named in `equal` is missing from both source and target, the rule applies because they are "equal". If all `equal` labels are absent on both sides, effectively every target is inhibited. List only labels that actually exist on both sides. If a label has a value on one side and is missing on the other, they are not equal, so no inhibition occurs.
- **An alert matching both sides does not inhibit itself.** An alert that matches both source and target is not inhibited by alerts for which the same is true (including itself). Still, designing source and target matchers so they never overlap is easier to reason about.
- **Naming a rule produces per-rule metrics.** Duplicate names are allowed, but per-rule metrics mix; give each rule a unique `name`.
- **Inhibition suppresses delivery, not the alert.** When the source resolves, previously inhibited alerts are sent on the next group cycle.

### 5.5 Silences and mute/active time intervals

A silence is an ad-hoc mute created through the UI, API, or `amtool silence add`, and always has an expiry. `mute_time_intervals` are recurring mutes defined in configuration. Both stop notifications, but a muted route still performs route matching normally. If a muted route matches with `continue: false`, it ends matching and alerts do not flow on to later routes. Put mutes on leaf routes or account for `continue` in the design.

Use a silence with a comment and expiry for planned work such as maintenance or a deployment, and delete it when the work is done. Recurring mutes such as "every Sunday before dawn" belong in configuration as `mute_time_intervals` with `time_intervals`, where they are easier to review.

### 5.6 What changed in Alertmanager 0.35.x and 0.34.2

| Version | Date | Change | Operational impact |
|---|---|---|---|
| 0.35.1 | 2026-11-24 | HTTP server idle timeout raised from 90s to 6m (#5744) | Stops the server from closing keep-alive connections before Prometheus's 5m client idle timeout and causing failed alert POSTs |
| 0.35.0 | 2026-11-09 | `auto-gomemlimit` feature flag promoted to the `--auto-gomemlimit` flag (#5464) | Breaking: `--enable-feature=auto-gomemlimit` is removed. It is off by default; on containers with a memory limit, enable `--auto-gomemlimit` to set GOMEMLIMIT automatically. Also has `--auto-gomemlimit.ratio` and `--auto-gomemlimit.refresh-interval` (0 detects the limit once at startup; useful when limits change, as with the VPA) |
| 0.35.0 | 2026-11-09 | Other features | Distroless image, experimental ConnectRPC API (`/api/`), new Mantine UI at `/ui/`, the `addDuration` template function, Telegram `timeout`, Slack thread replies (`post_updates_to_thread`), wrapping weekday ranges (`friday:monday`) |
| 0.34.2 | 2026-10-29 | CORS headers are no longer sent by default (#5664) | Cross-origin requests to `api/v2` are rejected. If an internal browser tool calls the Alertmanager API, set `--web.cors.origin` to a regex matching the full origin |

After changing configuration, validate syntax with `amtool check-config alertmanager.yml` and preview routing with `amtool config routes test --config.file=alertmanager.yml --tree service=payments-api severity=page`. Routing and inhibition are hard to read by eye, so put both commands in CI or your change procedure.

## 6. On-call operations and a checklist

### 6.1 Watchdog — a dead man's switch for the alert pipeline

No matter how good the SLO rules are, alerts go silent if Prometheus dies, rule evaluation stalls, or Alertmanager routing is misconfigured. To tell "no alerts" apart from "healthy", add an always-firing Watchdog alert.

```yaml
groups:
  - name: deadman
    rules:
      - alert: Watchdog
        expr: vector(1)
        labels:
          severity: none
        annotations:
          summary: "Alert pipeline heartbeat"
```

Give Watchdog `severity: none` and route it in Alertmanager to an external dead man's switch (a service that pages a human when heartbeats stop, such as PagerDuty Heartbeats or a service like Healthchecks). Use a short cycle — `group_wait: 10s`, `group_interval: 1m`, `repeat_interval: 5m` — so the external service pages when a heartbeat does not arrive in time. Check that your inhibition rules exclude Watchdog, for example with `target_matchers` set to `severity=~"page|ticket"`, and never put `mute_time_intervals` on the Watchdog route.

Two useful companion rules:

- **Rule evaluation failures**: watch skipped evaluations with something like `rate(prometheus_rule_group_iterations_missed_total[10m]) > 0`.
- **Missing data**: when critical metrics disappear, catch it with `absent_over_time(up{job="payments-api"}[10m])` or an external synthetic probe.

### 6.2 Alert text, runbooks, and dashboards

A good alert lets the recipient know what to do in the first 30 seconds. Put that information in labels and annotations.

- **Labels**: only small, stable values used for routing, such as `severity`, `team`, `service`, `slo`, and `cluster`. Never put high-cardinality values like request IDs or user IDs on alerts.
- **Annotations**: `summary` (one line), `description` (impact and scope), `runbook_url`, and `dashboard_url`. Prometheus alert templates can reference `$labels`, `$value`, and `$externalLabels` (external labels from configuration), so one text can be filled per service.
- **Runbook**: write it as "what to check → what to roll back → whom to notify". For example: roll back the recent deployment, relax rate limiting, check dependency health. When a latency SLI fires, review timeout and connection pool settings too ([Timeout and Connection Pool Design](/en/posts/timeout-and-connection-pool-design/)). When a dependency failure spreads, circuit breaker behavior affects alert resolution, so link the settings from [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/) into the runbook.
- **Dashboard**: put SLO attainment, remaining error budget, current and period burn rate, and per-window error ratios on one screen. Sloth's meta metrics (`slo:current_burn_rate:ratio`, `slo:period_error_budget_remaining:ratio`) can be used directly as panels.

### 6.3 On-call operations and alert-fatigue reviews

An alerting system is never finished; it has to be trimmed continuously. Once a month (or each sprint), review:

- **Pages per shift** and **the share that were actionable**. If you received a page and did nothing, or only confirmed the same thing again, that alert is not a page or should be deleted.
- **The top 10 rules by notifications sent**. Look in particular for rules that fire on cause metrics without `for` and convert them to symptom metrics.
- **Rules that never fired**. Often the threshold is too loose or the expression only yields an empty vector. Check `ALERTS` history along with rule evaluation errors.
- **Inhibition and grouping quality**. During a large outage, how many notifications did alerts collapse into, and is inhibition hiding anything it should not?

Share the error budget policy as well. A service that has spent its budget pauses feature releases and focuses on reliability work (stability fixes, more tests, better runbooks). Postmortem follow-ups should lead to changes in alerts, runbooks, or SLOs, and who changed what and when is recorded.

### 6.4 Checklist before going live

- [ ] SLIs are defined as "good events ÷ valid events" ratios, and latency is the share within a threshold, not an average.
- [ ] SLO target, period (28 or 30-day rolling), and error budget are calculated and documented, and the SLO is stricter than the SLA.
- [ ] The four windows (fast and slow page, fast and slow ticket) are chosen for the team's paging load, with short windows at 1/12 of long windows.
- [ ] Recording rules for eight windows follow `level:metric:operations` naming with identical `by (...)` aggregation, and handle zero denominators and low traffic (minimum traffic guard).
- [ ] Alert expressions strip the `window` label with `without (window)` so `and` matches, and the allowed error ratio in `14.4 * 0.001` matches each SLO.
- [ ] `promtool check rules` and `promtool test rules` run in CI, covering firing, non-firing, and empty-vector cases.
- [ ] Prometheus is on 3.17.0 or LTS 3.13.7, and rules or templates that used the reserved `__type__` and `__unit__` labels have been checked.
- [ ] SLOs are codified in a Sloth v0.16.0 spec with `sloth validate` in CI; in Kubernetes controller mode, cleanup of stale objects (GitOps) is settled.
- [ ] Alertmanager routes are split into page, ticket, Watchdog, and a default receiver; page routes use a short `group_wait` and ticket routes a long `repeat_interval`.
- [ ] Confirmed that `mute_time_intervals` are not inherited and set them on each leaf route, with `location: Asia/Seoul` in `time_intervals`.
- [ ] `equal` labels in inhibition rules exist on both source and target, source and target matchers do not overlap, and Watchdog is excluded from inhibition and mutes.
- [ ] Watchdog feeds an external dead man's switch, and `amtool check-config`, `amtool config routes test`, and a monthly alert-fatigue review are part of operating procedure.

---

The point of SLO alerting is to decide "when to wake someone" from how fast the budget is burning, not from intuition. Start from the four windows of Google's SRE Workbook, compute burn rates with Prometheus 3.17 recording and alerting rules, keep SLO specs as code with Sloth v0.16.0, and use Alertmanager 0.35.1 routing, grouping, and inhibition to send only the alerts a human needs. Add a Watchdog to watch for the pipeline going quietly dead, and only then can you trust "no alerts" to mean "healthy".
