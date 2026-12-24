-- markets can resolve a market as INVALID, when its question cannot be answered.
ALTER TABLE market_summaries DROP CONSTRAINT market_summaries_outcome_values;
ALTER TABLE market_summaries ADD CONSTRAINT market_summaries_outcome_values CHECK (outcome IN ('YES', 'NO', 'INVALID'));
