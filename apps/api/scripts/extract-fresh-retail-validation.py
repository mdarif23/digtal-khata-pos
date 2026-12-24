"""Prepare the public FreshRetailNet Parquet files for the offline forecast benchmark."""

import argparse
from pathlib import Path

import duckdb


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("train", type=Path)
parser.add_argument("evaluation", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()

with duckdb.connect() as connection:
    connection.read_parquet([str(args.train), str(args.evaluation)]).create_view("source")
    invalid = connection.sql("""
        SELECT count(*) FROM source
        WHERE coalesce(length(hours_sale), 0) <> 24 OR coalesce(length(hours_stock_status), 0) <> 24
           OR stock_hour6_22_cnt IS DISTINCT FROM list_sum(list_slice(hours_stock_status, 7, 22))
    """).fetchone()[0]
    if invalid:
        raise ValueError(f"{invalid} records have inconsistent hourly stockout annotations.")

    series = connection.sql("""
        SELECT city_id AS city, store_id AS store, product_id AS product,
               list(dt ORDER BY dt) AS dates,
               list(list_sum(list_slice(hours_sale, 7, 22)) ORDER BY dt) AS sales,
               list(stock_hour6_22_cnt ORDER BY dt) AS stockout_hours
        FROM source
        GROUP BY city_id, store_id, product_id
        ORDER BY city_id, store_id, product_id
    """)
    series.create_view("series")
    connection.execute("COPY series TO ? (FORMAT JSON)", [str(args.output)])
