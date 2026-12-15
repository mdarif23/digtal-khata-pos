# Inventory Intelligence forecast validation

The 30-day moving average is now the default statistical forecast. The variant's **Compare forecast models** panel retains eligible estimates and historical accuracy for the other models. Replenishment, purchasing and scheduled refreshes use the shared default forecast.

## Rerun with the new default

The rerun used the same verified inputs, dates, history window, stockout rules and holdout cases as the original evaluation. It reproduced the previous automatic scores alongside the new default.

| Dataset and horizon | Forecast coverage | Scored coverage | Former automatic WAPE | Default WAPE | Default signed bias |
| --- | ---: | ---: | ---: | ---: | ---: |
| M5, 7 days | 99.98% | 99.98% | 42.85% | 38.60% | +3.61% |
| M5, 30 days | 99.98% | 99.98% | 34.22% | 30.34% | −3.52% |
| FreshRetailNet, 7 days | 73.23% | 10.56% | 26.01% | 25.90% | −3.46% |
| FreshRetailNet, 30 days | 73.10% | 0.94% | 28.38% | 28.38% | +19.78% |

Forecast and scoring counts were identical to the original evaluation at both horizons. The grocery results remain conditional on stockout-free holdouts, with only 468 scored 30-day forecasts.

Backend compilation, 48 backend unit tests, 11 disposable PostgreSQL integration tests and 21 POS tests passed. The POS production build and Chromium comparison check also passed. The benchmark ran offline, and the verification used disposable database fixtures. No schema changes or deployment were made.

## Original evaluation

| Dataset and horizon | Forecasts issued | Forecasts scored | Selected forecast WAPE | Moving-average WAPE | Signed bias | MAE per period |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| M5, 7 days | 91,398 / 91,419 (99.98%) | 91,398 (99.98%) | 42.85% | 38.60% | +5.66% | 3.80 units |
| M5, 30 days | 91,398 / 91,419 (99.98%) | 91,398 (99.98%) | 34.22% | 30.34% | −2.38% | 13.95 units |
| FreshRetailNet, 7 days | 36,617 / 50,000 (73.23%) | 5,281 (10.56%) | 26.01% | 25.90% | −3.32% | 2.30 normalized units |
| FreshRetailNet, 30 days | 36,552 / 50,000 (73.10%) | 468 (0.94%) | 28.38% | 28.38% | +19.78% | 7.61 normalized units |

WAPE is the sum of absolute errors divided by the sum of actual sales. Bias is signed forecast error divided by actual sales. Positive bias means overforecasting. Errors use total sales per product, store, origin and horizon. Both models use the same scored cases. Zero-sale periods still contribute absolute error. FreshRetailNet uses the publisher's normalized sales scale.

- M5 moving-average WAPE was lower at all three forecast origins for both horizons. At 30 days, sparse-selling items had 56.56% WAPE and −19.96% bias with the selected model, versus 52.08% WAPE with the moving average. Sparse selling means positive sales on at most half of the eligible days in the 30-day window.
- M5 medium-confidence forecasts had lower observed error than low-confidence forecasts on their respective cohorts. At 30 days, WAPE was 21.05% for 12,878 medium-confidence cases and 43.21% for 78,520 low-confidence cases.
- FreshRetailNet recorded at least one stockout hour on 2,135,444 of 4,850,000 product-store days (44.03%). Only 5,874 seven-day windows and 494 thirty-day windows had no annotated stockout hours. Some of those still lacked enough usable training days. The 30-day test had 60 prior days, so the rolling calibration could not pick an alternative and all issued forecasts used the moving average.

The results support keeping the moving average as the benchmark for evaluating any model-selection change. Business-specific accuracy remains unmeasured. The long-history benchmark uses weekly listings in place of direct stock evidence, and the stockout benchmark uses a heavily censored perishable-grocery panel. Its WAPE applies to the subset of forecasts with stockout-free holdouts.

## Test design

- The isolated runner imported ezPos's existing statistical forecasting and evidence-eligibility calculations directly. It used a 30-day observation window and held each evaluation period outside the model fitting data. It compared the automatically selected model with ezPos's in-stock-day moving average. Manual overrides, replenishment, database replay and production integrations were outside this offline test.
- M5 covered 30,490 product-store series at 10 US stores and the food, hobbies and household categories. Forecasts began on October 25, 2015, January 24, 2016, and April 23, 2016. A series entered an origin's roster if it had a weekly price listing in the preceding 90 days. Listed days were treated as observable, including zero-sales days. Unlisted days were excluded. Weekly listing indicates an item was offered and cannot confirm it stayed in stock. [M5 competition materials](https://github.com/Mcompetitions/M5-methods) · [M5 dataset archive](https://zenodo.org/records/12636070)
- FreshRetailNet covered 50,000 product-store series at 898 stores across 18 cities. The 7-day holdout ran June 26 to July 2, 2024, using the official evaluation split. The 30-day holdout ran May 27 to June 25, 2024, with the evaluation split excluded from that forecast. Sales were summed over 06:00–22:00 and any annotated stockout hour made that day ineligible. The stockout count was checked against the hourly flags for every source record. [FreshRetailNet-50K, Dingdong](https://huggingface.co/datasets/Dingdong-Inc/FreshRetailNet-50K)
- Forecast coverage is issued forecasts divided by product-store origins evaluated. Accuracy coverage is scored forecasts divided by the same denominator. A scored case needs a forecast and all horizon days to be eligible. Both measurements retain instances where no forecast could be issued.

## Reproduce locally

Download and verify the public files in a temporary directory. The M5 archive listed above has MD5 `86f57416a314197f40a17cc6fc60cbb4`. FreshRetailNet revision `01a4be6` has SHA-256 `6706832db892bbae4969c19d87e07975d2543d2ba7d7d4756360654785de5a3d` for `train.parquet` and `1b118840664280c6b88bffc84c80ee1f54c05d911e354b7599e5da10995e960e` for `eval.parquet`.

From `ezPosBackend`, with the existing Node dependencies installed and DuckDB 1.5.0 available in an isolated Python environment, run the following commands with the dataset paths substituted.

```text
node --import tsx scripts/validate-retail-forecasts.ts <extracted-m5-directory> <m5-results.json>
python scripts/extract-fresh-retail-validation.py <train.parquet> <eval.parquet> <fresh-series.jsonl>
node --import tsx scripts/validate-fresh-retail-forecasts.ts <fresh-series.jsonl> <fresh-results.json>
```

Backend TypeScript compilation and all 21 demand analytics tests passed. Both benchmarks ran locally from the compiled scripts against the public inputs. The run used no business database and made no schema changes or deployment.
