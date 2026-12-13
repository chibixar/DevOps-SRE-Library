# Deep Dive: Unit Economics Methodology

## Why Aggregate Spend Is the Wrong Primary Signal

A monthly cloud bill trending upward is, by itself, an answerable-only-with-more-context observation — the question that actually matters for business decision-making is whether cost is growing *faster or slower* than the activity driving it. Unit economics reframes raw spend into a cost-per-meaningful-unit figure, making growth-adjusted comparisons possible across time periods where raw traffic/scale itself changed.

```
Cost per unit = Total attributable infrastructure cost / Total units of business activity

Example units, by business model:
- SaaS, per-customer billing: cost per active customer per month
- API product: cost per 1,000 API requests served
- E-commerce: cost per completed transaction / cost per order processed
- Content platform: cost per 1,000 page views, or cost per hour of video streamed
```

---

## Choosing the Right Unit

The unit chosen must correlate with what actually *drives* infrastructure cost, not merely with what's easiest to report or what the business most readily tracks for revenue purposes — these are sometimes, but not always, the same denominator.

| Candidate unit | When it's the right choice | When it's misleading |
|---|---|---|
| Per customer | Customers have roughly homogeneous usage patterns | A small number of enterprise customers with 100x the usage of typical customers skews the average, hiding meaningful per-segment variance |
| Per request/transaction | Usage is the dominant cost driver and is metered consistently | Request cost varies wildly by request type (a search query vs a video transcode job) — a single blended "cost per request" can mask one request type's cost spiraling while another's improves |
| Per GB processed/stored | Storage- or data-pipeline-heavy workloads | Less meaningful for compute-bound workloads where data volume isn't the primary cost driver |

> **Gotcha:** a single blended unit-economics number across a heterogeneous product (multiple product lines, wildly different request types/costs) frequently averages away the signal that matters.
>
> - **Fix** — segment unit economics by product line/workload type, not just one company-wide blended number.
> - **Why** — a real regression in one segment gets diluted into invisibility by a blended average.
> - **General principle** — an average hides variance, applied here to cost reporting.

---

## Separating Fixed vs Variable Cost Components

```
Total infra cost = Fixed cost (doesn't scale with usage) + Variable cost (scales with usage)

Fixed examples: baseline control-plane cost (Kubernetes control plane, a shared
  observability stack sized for the platform as a whole, not per-tenant),
  committed Reserved Instance/Savings Plan baseline capacity.

Variable examples: autoscaled compute responding directly to request volume,
  data transfer proportional to traffic, per-request third-party API costs.
```

A healthy unit-economics trend shows cost-per-unit *improving* (decreasing) as scale grows:

- **Why** — fixed costs get amortized across a larger unit count, while variable costs track usage roughly linearly.
- **Name** — the mathematical signature is sometimes called economies of scale in infrastructure cost.

Its *absence* — cost-per-unit flat or worsening as scale grows — is itself a diagnostic signal:

| Possible cause | Meaning |
|---|---|
| The fixed/variable split assumption is wrong for this architecture | More of the cost is actually variable than assumed |
| Genuine new inefficiency introduced as the system scales | A non-linear cost driver, e.g. cross-service chattiness growing faster than linear with service count (see `15-architecture-patterns`) |

---

## Worked Example: Diagnosing a Unit-Economics Regression

Scenario: total infrastructure spend grew 45% year-over-year; revenue and active-customer count both grew 50% in the same period.

- **Superficial read** — "cost grew nearly as fast as revenue," so things look roughly fine.
- **Careful read** — a unit-economics breakdown reveals a more specific, more actionable picture.

1. **Establish the baseline unit metric**: cost per active customer per month. Last year: USD 14.20/customer/month. This year: USD 13.73/customer/month (14.20 × 1.45 / 1.50) — a modest, about 3%, **improvement** despite the large raw cost increase, since customer count grew faster than cost. At this level, the story looks healthy.
2. **Segment by product line** (the company has two products: a legacy product and a newer, faster-growing product):
   - Legacy product's cost-per-customer improved further — economies of scale materializing as expected, consistent with its mature, largely-fixed-cost architecture.
   - The newer product's cost-per-customer *worsened* by 18% — masked entirely by the blended average in step 1.
3. **Investigate the newer product's cost driver specifically**:
   - Its architecture makes significantly more cross-service synchronous calls per customer request than the legacy product — an N+1-style chattiness pattern introduced during a recent microservices decomposition.
   - Each additional customer now drives disproportionately more inter-service traffic (and associated data-transfer + compute cost) than the original capacity model assumed.
   - This is a genuine architectural inefficiency, not a pricing or scale-economics issue.
4. **Action**: redirect engineering effort toward the specific architectural issue (reducing call chattiness, batching cross-service calls — see `15-architecture-patterns`).
   - The alternative — a generic "cut cloud spend" directive applied blindly across the company — would have pressured the *already-healthy* legacy team to cut costs it didn't need to cut.
   - Meanwhile the actual regression in the new product would stay undiscovered and unaddressed.

> **Key insight:** this is the core argument for unit economics as a required lens before acting on raw spend trends.
>
> - The blended, company-wide number was directionally reassuring and operationally useless.
> - The segmented breakdown immediately located both the real problem and the specific, correct intervention.
> - The pattern recurs whenever cost conversations happen one level more aggregated than the actual cost driver lives.
