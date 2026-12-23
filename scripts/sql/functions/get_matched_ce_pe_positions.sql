CREATE OR REPLACE FUNCTION get_matched_ce_pe_positions(p_days INT DEFAULT 10)
RETURNS TABLE (
    tradingsymbol TEXT,
    net_quantity NUMERIC
)
LANGUAGE sql
STABLE
AS $$
    WITH positions AS (
        SELECT 
            t.tradingsymbol,
            LEFT(t.tradingsymbol, LENGTH(t.tradingsymbol) - 2) AS base_symbol,
            SUM(CASE WHEN t.transaction_type = 'SELL' THEN -t.quantity ELSE t.quantity END) AS net_qty
        FROM transactions t
        WHERE t.exchange = 'NFO' 
          AND t.product = 'NRML'
          and t.tag='chase_synthfutures'
          AND t.order_timestamp > NOW() - make_interval(days => p_days)
          AND (t.tradingsymbol LIKE '%CE' OR t.tradingsymbol LIKE '%PE')
        GROUP BY t.tradingsymbol
        HAVING SUM(CASE WHEN t.transaction_type = 'SELL' THEN -t.quantity ELSE t.quantity END) <> 0
    ),
    paired AS (
        SELECT 
            p.tradingsymbol,
            p.net_qty,
            p.base_symbol,
            SUM(p.net_qty) OVER (PARTITION BY p.base_symbol) AS pair_sum,
            COUNT(*) OVER (PARTITION BY p.base_symbol) AS leg_count
        FROM positions p
    )
    SELECT p.tradingsymbol::TEXT, p.net_qty::NUMERIC
    FROM paired p
    WHERE p.leg_count = 2 
      AND p.pair_sum = 0
    ORDER BY p.base_symbol, p.tradingsymbol;
$$;